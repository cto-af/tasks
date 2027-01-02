import {Tasks, databasePath} from './index.js';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import {promisify, styleText} from 'node:util';
import type {Output} from './utils.js';
import type {Readable} from 'node:stream';
import type {Stats} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {execFile} from 'node:child_process';
import {hash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';

interface Streams {
  stdin: Readable & {isTTY?: boolean};
  stdout: Output;
  stderr: Output;
}

/**
 * Detect the shell used for completion scripts.
 *
 * @returns The supported shell name.
 * @throws If SHELL is unset or unsupported.
 */
export function completionShell(): 'fish' | 'bash' | 'zsh' {
  const shell = path.basename(process.env.SHELL ?? '');
  if (shell !== 'fish' && shell !== 'bash' && shell !== 'zsh') {
    throw new Error(`Unsupported shell: ${shell || 'SHELL is unset'}. Expected bash, zsh or fish.`);
  }
  return shell;
}

async function statIfPresent(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function skipped(stream: Output, message: string): void {
  const text = stream.isTTY ? styleText('dim', message, {stream}) : message;
  stream.write(`${text}\n`);
}

async function installShell(
  home: string,
  {stdout, stderr}: Streams
): Promise<void> {
  let shell;
  try {
    shell = completionShell();
  } catch (error) {
    skipped(stderr, `${(error as Error).message} Skipping completions.`);
    return;
  }
  const fish = shell === 'fish';
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const files = {
    fish: path.join(config, 'fish/config.fish'),
    zsh: path.join(process.env.ZDOTDIR || home, '.zshrc'),
    bash: path.join(home, '.bashrc'),
  };
  const file = files[shell];
  const previous = await statIfPresent(file) ? await readFile(file, 'utf8') : '';
  const newline = previous.includes('\r\n') ? '\r\n' : '\n';
  const start = '# >>> t install >>>';
  const end = '# <<< t install <<<';
  const source = fish ? 't completions | source' : 'source <(t completions)';
  const block = [
    start,
    '# Load task completions when t is on PATH.',
    fish ? 'if status is-interactive; and command -sq t' : 'if command -v t >/dev/null 2>&1; then',
    ...shell === 'zsh' ?
      [
        '    if ! command -v compdef >/dev/null 2>&1; then',
        '        autoload -Uz compinit && compinit -i -D',
        '    fi',
      ] :
      [],
    shell === 'bash' ? '    eval "$(t completions)"' : `    ${source}`,
    fish ? 'end' : 'fi',
    end,
  ];
  const lines = previous.split(newline);
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  if (first !== -1 || last !== -1) {
    if (first < 0 || last <= first ||
        lines.lastIndexOf(start) !== first ||
        lines.lastIndexOf(end) !== last) {
      throw new Error(`Invalid t install markers in ${file}`);
    }
    lines.splice(first, last - first + 1, ...block);
  } else if (lines.includes(source)) {
    lines.splice(lines.indexOf(source), 1, ...block);
  } else {
    if (lines.at(-1) === '') {
      lines.pop();
    }
    lines.push(...block, '');
  }
  const next = lines.join(newline);
  if (previous === next) {
    stdout.write(`Completions unchanged in ${file}\n`);
  } else {
    await mkdir(path.dirname(file), {recursive: true});
    await writeFile(file, next);
    stdout.write(`Installed completions in ${file}\n`);
  }
}

async function installSkill(
  dir: string,
  files: readonly string[],
  {stdout, stderr}: Streams
): Promise<void> {
  const manifest = path.join(dir, '.t-install.json');
  const existing = await statIfPresent(dir);
  if (existing && !existing.isDirectory()) {
    skipped(stderr, `Skipping existing path ${dir}`);
    return;
  }
  const state = await statIfPresent(manifest);
  if (state && !state.isFile()) {
    throw new Error(`Invalid installation record: ${manifest}`);
  }
  const previous = state ? await readFile(manifest, 'utf8') : '{}';
  const installed: {[key: string]: string} = JSON.parse(previous);
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) {
    throw new Error(`Invalid installation record: ${manifest}`);
  }
  for (const name of files) {
    const file = path.join(dir, name);
    const parent = path.dirname(file);
    const folder = await statIfPresent(parent);
    if (folder && !folder.isDirectory()) {
      skipped(stderr, `Skipping existing path ${parent}`);
      continue;
    }
    const bundled = await readFile(new URL(`../${name}`, import.meta.url));
    const info = await statIfPresent(file);
    const current = info?.isFile() ? await readFile(file) : undefined;
    if (current?.equals(bundled)) {
      stdout.write(`Unchanged ${file}\n`);
      continue;
    } else if (info && (!current || hash('sha256', current) !== installed[name])) {
      skipped(stderr, `Preserving locally modified or unmanaged ${file}`);
      continue;
    } else {
      await mkdir(parent, {recursive: true});
      await writeFile(file, bundled, {flag: info ? 'w' : 'wx'});
      stdout.write(`${info ? 'Updated' : 'Installed'} ${file}\n`);
    }
    installed[name] = hash('sha256', bundled);
  }
  const next = JSON.stringify(installed, null, 2);
  if (next !== previous) {
    await writeFile(manifest, next);
  }
}

async function ask({stdin, stderr}: Streams): Promise<boolean> {
  if (!stdin.isTTY) {
    skipped(stderr, 'Skipping shared skill without a terminal. Use --yes to create ~/.agents.');
    return false;
  }
  const input = createInterface({input: stdin, output: stderr});
  try {
    stderr.write('Create ~/.agents to install the tasks skill? [y/N] ');
    const answer = await input[Symbol.asyncIterator]().next();
    if (!answer.done && /^(?:y|yes)$/iu.test(answer.value.trim())) {
      return true;
    }
    skipped(stderr, 'Skipping shared skill because ~/.agents was not created.');
    return false;
  } finally {
    input.close();
  }
}

async function installVSCode({stdout, stderr}: Streams): Promise<void> {
  const run = promisify(execFile);
  const args = ['--install-extension', 'cto-af.cto-af-tasks'];
  const env = {...process.env};
  if (process.platform === 'darwin') {
    const bin = 'Applications/Visual Studio Code.app/Contents/Resources/app/bin';
    env.PATH = [env.PATH, path.join(homedir(), bin), `/${bin}`].filter(Boolean).join(path.delimiter);
  }
  const windows = process.platform === 'win32';
  try {
    if (windows) {
      const paths = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
      const launchers = await Promise.all(paths.map(dir => statIfPresent(path.join(dir, 'code.cmd'))));
      if (!launchers.some(Boolean)) {
        skipped(stdout, 'Skipping VS Code extension because code.cmd was not found.');
        return;
      }
    }
    // Look up code.cmd on PATH without searching the current directory.
    const pending = windows ?
      run('cmd.exe', [
        '/d',
        '/c',
        'for %i in (code.cmd) do if not "%~$PATH:i"=="" "%~$PATH:i"',
        ...args,
      ], {windowsVerbatimArguments: true}) :
      run('code', args, {env});
    pending.child.once('spawn', () => {
      stdout.write('Installing VS Code extension cto-af.cto-af-tasks…\n');
    });
    const result = await pending;
    stdout.write(result.stdout || 'VS Code extension ready.\n');
    stderr.write(result.stderr);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      skipped(stdout, 'Skipping VS Code extension because code was not found.');
    } else {
      stderr.write(`Could not install the VS Code extension: ${(error as Error).message}\n`);
    }
  }
}

/**
 * Set up the database, shell completions, agent skill and VS Code extension.
 *
 * @param streams Command input and output.
 * @param options Installation preferences.
 * @param options.yes Create the shared agent directory without prompting.
 * @param options.vscode Install the extension if VS Code is available.
 */
export async function install(
  streams: Streams,
  {yes, vscode}: {yes?: boolean; vscode: boolean}
): Promise<void> {
  const {stdout} = streams;
  {
    using _tasks = await Tasks.open();
    stdout.write(`Database ready: ${databasePath()}\n`);
  }
  const home = homedir();
  await installShell(home, streams);
  const agents = path.join(home, '.agents');
  const shared = path.join(agents, 'skills/tasks');
  const enabled = Boolean(await statIfPresent(agents)) || yes ||
    await ask(streams);
  if (enabled) {
    await installSkill(shared, ['SKILL.md', 'agents/openai.yaml'], streams);
  }
  const claude = path.join(home, '.claude');
  if (await statIfPresent(claude)) {
    await installSkill(path.join(claude, 'skills/tasks'), ['SKILL.md'], streams);
  } else {
    skipped(stdout, 'Skipping Claude skill because ~/.claude was not found.');
  }
  if (vscode) {
    await installVSCode(streams);
  } else {
    skipped(stdout, 'Skipping VS Code extension (--no-vscode).');
  }
}
