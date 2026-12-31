import type {Readable, Writable} from 'node:stream';
import {Tasks, databasePath} from './index.js';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import type {Stats} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {hash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';

interface Streams {
  stdin: Readable & {isTTY?: boolean};
  stdout: Writable;
  stderr: Writable;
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

async function installShell(
  home: string,
  {stdout, stderr}: Streams
): Promise<void> {
  let shell;
  try {
    shell = completionShell();
  } catch (error) {
    stderr.write(`${(error as Error).message} Skipping completions.\n`);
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
    stderr.write(`Skipping existing path ${dir}\n`);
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
      stderr.write(`Skipping existing path ${parent}\n`);
      continue;
    }
    const bundled = await readFile(new URL(`../${name}`, import.meta.url));
    const info = await statIfPresent(file);
    const current = info?.isFile() ? await readFile(file) : undefined;
    if (current?.equals(bundled)) {
      stdout.write(`Unchanged ${file}\n`);
      continue;
    } else if (info && (!current || hash('sha256', current) !== installed[name])) {
      stderr.write(`Preserving locally modified or unmanaged ${file}\n`);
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
    stderr.write('Skipping ~/.agents creation without a terminal. Use --yes to create it.\n');
    return false;
  }
  const input = createInterface({input: stdin, output: stderr});
  try {
    stderr.write('Create ~/.agents to install the tasks skill? [y/N] ');
    const answer = await input[Symbol.asyncIterator]().next();
    return !answer.done && /^(?:y|yes)$/iu.test(answer.value.trim());
  } finally {
    input.close();
  }
}

/**
 * Set up the database, shell completions and agent skill for this user.
 *
 * @param streams Command input and output.
 * @param yes Create the shared agent directory without prompting.
 */
export async function install(streams: Streams, yes: boolean): Promise<void> {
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
  if (!await statIfPresent(claude)) {
    return;
  }
  await installSkill(path.join(claude, 'skills/tasks'), ['SKILL.md'], streams);
}
