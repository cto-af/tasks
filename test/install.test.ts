import {PassThrough, Readable} from 'node:stream';
import {type TestContext, test} from 'node:test';
import {lstat, mkdir, readFile, readlink, rename, symlink, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fixture} from './fixture.ts';
import {hash} from 'node:crypto';
import {openTaskDatabase} from '#storage';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const url = pathToFileURL(path.resolve('lib/cli.js'));
const {createProgram}: typeof import('../lib/cli.js') = await import(url.href);

interface Result {out: string; err: string}

async function setup(t: TestContext, shell = 'fish', platform: NodeJS.Platform = 'linux', tty = false): Promise<{
  dir: string;
  file: string;
  agents: string;
  claude: string;
  config: string;
  setEnv(key: string, value?: string): void;
  run(answer?: string, ...args: string[]): Promise<Result>;
}> {
  const {dir, file, setEnv} = await fixture(t);
  setEnv('HOME', dir);
  // Never invoke a developer's installed copy of VS Code.
  setEnv('PATH', dir);
  t.mock.property(process, 'platform', platform);
  setEnv('SHELL', `/bin/${shell}`);
  setEnv('XDG_CONFIG_HOME');
  setEnv('ZDOTDIR');
  const agents = path.join(dir, '.agents/skills/tasks');
  const claude = path.join(dir, '.claude/skills/tasks');
  const config = path.join(dir, '.config/fish/config.fish');
  async function run(answer?: string, ...args: string[]): Promise<Result> {
    const stdin = Object.assign(Readable.from(answer ? [answer] : []), {
      isTTY: answer !== undefined,
    });
    const stdout = Object.assign(new PassThrough(), {isTTY: tty});
    const stderr = Object.assign(new PassThrough(), {isTTY: tty});
    const result = {out: '', err: ''};
    stdout.setEncoding('utf8').on('data', text => {
      result.out += text;
    });
    stderr.setEncoding('utf8').on('data', text => {
      result.err += text;
    });
    const program = createProgram({stdin, stdout, stderr});
    await program.parseAsync(['install', ...args], {from: 'user'});
    return result;
  }
  return {dir, file, agents, claude, config, setEnv, run};
}

test('report skipped steps in plain text when redirected', async t => {
  const {run, setEnv} = await setup(t);
  setEnv('FORCE_COLOR', '1');
  const {out, err} = await run('no\n');
  assert.match(err, /Skipping shared skill/u);
  assert.match(out, /Skipping Claude skill/u);
  assert.match(out, /Skipping VS Code extension because code was not found/u);
  assert.ok(!(out + err).includes('\x1B'));
  assert.ok(!out.includes('Installing VS Code'));
});

test('dim skipped steps on color terminals', async t => {
  const {run, setEnv} = await setup(t, 'unknown', 'linux', true);
  setEnv('NO_COLOR');
  setEnv('FORCE_COLOR', '1');
  const {out, err} = await run(undefined, '--no-vscode');
  assert.ok(out.includes('\x1B[2mSkipping VS Code extension (--no-vscode).\x1B[22m'));
  assert.ok(err.includes('\x1B[2mUnsupported shell'));
  assert.ok(err.includes('\x1B[2mSkipping shared skill'));
});

test('install the Marketplace extension independently of the agent skill', async t => {
  const {dir, run} = await setup(t);
  const code = path.join(dir, 'code');
  await writeFile(code, `#!${process.execPath}
    process.stdout.write(JSON.stringify(process.argv.slice(2)));
  `, {mode: 0o755});
  const args = JSON.stringify(['--install-extension', 'cto-af.cto-af-tasks']);
  const {out} = await run('no\n');
  assert.ok(out.includes(`Installing VS Code extension cto-af.cto-af-tasks…\n${args}`));
  assert.ok(!(await run(undefined, '--no-vscode')).out.includes(args));
  await writeFile(code, `#!${process.execPath}\n`);
  assert.match((await run()).out, /VS Code extension ready/u);
  await writeFile(code, `#!${process.execPath}
    process.stderr.write('Marketplace offline');
    process.exitCode = 1;
  `);
  const {err} = await run(undefined, '--yes');
  assert.match(err, /Could not install the VS Code extension/u);
  assert.match(err, /Marketplace offline/u);
});

test('find the macOS application when code is missing from PATH', async t => {
  const {dir, run} = await setup(t, 'fish', 'darwin');
  const bin = path.join(dir, 'Applications/Visual Studio Code.app/Contents/Resources/app/bin');
  await mkdir(bin, {recursive: true});
  await writeFile(path.join(bin, 'code'), `#!${process.execPath}
    process.stdout.write('macOS launcher');
  `, {mode: 0o755});
  assert.match((await run()).out, /macOS launcher/u);
});

test('invoke the Windows batch launcher through cmd', async t => {
  const {dir, run, setEnv} = await setup(t, 'bash', 'win32');
  setEnv('PATH');
  assert.match((await run()).out, /code.cmd was not found/u);
  setEnv('PATH', dir);
  await writeFile(path.join(dir, 'code.cmd'), '');
  await writeFile(path.join(dir, 'cmd.exe'), `#!${process.execPath}
    process.stdout.write(process.argv.slice(2).join(' '));
  `, {mode: 0o755});
  const {out} = await run();
  assert.ok(out.includes('code.cmd'));
  assert.ok(out.endsWith('--install-extension cto-af.cto-af-tasks'));
});

test('install upgrades the Fish hook and installs independent Claude files', async t => {
  const {dir, file, agents, claude, config, run} = await setup(t);
  await mkdir(path.join(dir, '.claude'));
  await mkdir(path.dirname(config), {recursive: true});
  await writeFile(config, '# before\nt completions | source\n# after\n');
  assert.match((await run('Yes\n')).err, /Create ~\/.agents/u);
  using db = await openTaskDatabase({file});
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 0);
  const script = await readFile(config, 'utf8');
  assert.ok(script.startsWith('# before\n'));
  assert.ok(script.includes('command -sq t'));
  assert.ok(script.endsWith('# after\n'));
  assert.equal(script.split('t completions | source').length, 2);
  assert.ok((await lstat(claude)).isDirectory());
  const second = await run();
  assert.equal(second.err, '');
  assert.equal(await readFile(config, 'utf8'), script);
  assert.deepEqual(await readFile(path.join(claude, 'SKILL.md')), await readFile('SKILL.md'));
  await assert.rejects(lstat(path.join(claude, 'agents')), {code: 'ENOENT'});
  assert.deepEqual(await readFile(path.join(agents, 'agents/openai.yaml')), await readFile('agents/openai.yaml'));
  await writeFile(path.join(claude, 'SKILL.md'), 'Claude only');
  assert.match((await run()).err, /Preserving locally modified/u);
  assert.deepEqual(await readFile(path.join(agents, 'SKILL.md')), await readFile('SKILL.md'));
  assert.equal(await readFile(path.join(claude, 'SKILL.md'), 'utf8'), 'Claude only');
});

test('preserve local edits across upgrades and refresh untouched files', async t => {
  const {agents, run} = await setup(t, 'bash');
  await run(undefined, '--yes');
  const skill = path.join(agents, 'SKILL.md');
  const yaml = path.join(agents, 'agents/openai.yaml');
  const record = path.join(agents, '.t-install.json');
  const installed = JSON.parse(await readFile(record, 'utf8'));
  installed['agents/openai.yaml'] = hash('sha256', 'old');
  await writeFile(record, JSON.stringify(installed));
  await writeFile(yaml, 'old');
  await writeFile(skill, 'my changes');
  for (let i = 0; i < 2; i++) {
    assert.match((await run()).err, /Preserving locally modified/u);
    assert.equal(await readFile(skill, 'utf8'), 'my changes');
    assert.deepEqual(await readFile(yaml), await readFile('agents/openai.yaml'));
  }
});

test('skip shared installation on decline, EOF or no terminal', async t => {
  const {dir, agents, claude, setEnv, run} = await setup(t, 'zsh');
  setEnv('ZDOTDIR', path.join(dir, 'zsh'));
  await mkdir(path.join(dir, '.claude'));
  await run('no\n');
  await run('');
  assert.match((await run()).err, /--yes/u);
  await assert.rejects(readFile(agents), {code: 'ENOENT'});
  assert.match(await readFile(path.join(dir, 'zsh/.zshrc'), 'utf8'), /command -v t/u);
  assert.deepEqual(await readFile(path.join(claude, 'SKILL.md')), await readFile('SKILL.md'));
  await assert.rejects(lstat(path.join(claude, 'agents')), {code: 'ENOENT'});
});

test('preserve unmanaged files and symlinks with unsupported shell', async t => {
  const {dir, agents, claude, run} = await setup(t, 'unknown');
  await mkdir(agents, {recursive: true});
  await mkdir(path.dirname(claude), {recursive: true});
  await symlink(dir, claude);
  await symlink(dir, path.join(agents, 'agents'));
  const skill = path.join(agents, 'SKILL.md');
  await writeFile(skill, 'custom');
  const {err} = await run();
  assert.match(err, /Unsupported shell/u);
  assert.match(err, /Skipping existing path/u);
  assert.equal(await readFile(skill, 'utf8'), 'custom');
  assert.equal(await readlink(claude), dir);
});

test('unsupported schema stops installation before writing configuration', async t => {
  const {file, config, run} = await setup(t);
  using db = await openTaskDatabase({file});
  db.exec('PRAGMA user_version = 999');
  await assert.rejects(run(undefined, '-y'), /999/u);
  await assert.rejects(readFile(config), {code: 'ENOENT'});
});

test('respect XDG_CONFIG_HOME and reject malformed markers', async t => {
  const {dir, run, setEnv} = await setup(t);
  setEnv('XDG_CONFIG_HOME', dir);
  await run();
  const file = path.join(dir, 'fish/config.fish');
  await writeFile(file, '# >>> t install >>>\r\n');
  await assert.rejects(run(), /Invalid t install markers/u);
});

test('invalid installation records cannot authorize overwrites', async t => {
  const {agents, run} = await setup(t);
  await mkdir(agents, {recursive: true});
  const record = path.join(agents, '.t-install.json');
  await writeFile(record, 'null');
  await assert.rejects(run(), /Invalid installation record/u);
  const other = path.join(agents, 'agents');
  await mkdir(other);
  const skill = path.join(agents, 'SKILL.md');
  await writeFile(skill, 'custom');
  await rename(record, path.join(other, 'record'));
  await symlink(other, record);
  await assert.rejects(run(), /Invalid installation record/u);
  assert.equal(await readFile(skill, 'utf8'), 'custom');
});

test('report inaccessible configuration paths', async t => {
  const {dir, run, setEnv} = await setup(t);
  const file = path.join(dir, 'plain');
  await writeFile(file, '');
  setEnv('XDG_CONFIG_HOME', file);
  await assert.rejects(run(), {code: 'ENOTDIR'});
});
