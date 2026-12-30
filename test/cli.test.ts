import {PassThrough, Readable} from 'node:stream';
import {insert, openTasks, write} from '@cto.af/tasks';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fixture} from './fixture.ts';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

const url = pathToFileURL(path.resolve('lib/cli.js'));
const {createProgram}: typeof import('../lib/cli.js') = await import(url.href);

async function run(args: string[], input = ''): Promise<string> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = Readable.from([input]);
  const program = createProgram({stdin, stdout, stderr});
  for (const command of [program, ...program.commands]) {
    command.exitOverride();
  }
  let output = '';
  stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
  });
  await program.parseAsync(args, {from: 'user'});
  assert.equal(stderr.read(), null);
  return output.replace(/\n$/u, '');
}

test('each list allocates independent IDs and reuses gaps', async t => {
  const {dir} = await fixture(t);
  assert.equal(await run(['add', 'first']), '0');
  assert.equal(await run(['add', 'second']), '1');
  assert.equal(await run(['add', '-g', 'global']), '0');
  assert.equal(await run(['-C', dir, 'add', 'other']), '0');
  await assert.rejects(run(['del', '0', '9']), /No task 9/u);
  assert.equal(await run(['count']), '2');
  await run(['done', '0']);
  assert.equal(await run(['add', '--', '-third']), '0');
  assert.equal(await run([]), '1  second\n0  -third');
  assert.equal(await run(['ls', '-g']), '0  global');
  const long = await run(['ls', '-l', '-g']);
  assert.match(long, /^0 {2}\d{4}-.*global$/u);
  assert.equal(await run(['ls', '-lg']), long);
  assert.equal(await run(['ls', '-gl']), long);
  assert.equal(await run(['find', '-lg', 'global']), long);
  assert.equal(await run(['-lg', 'ls']), long);
  await assert.rejects(run(['del', '-a', '0']), /--all requires/u);
  await assert.rejects(run(['add', '-l', 'invalid']), /--long requires/u);
  await assert.rejects(run(['ls', '-ag']), /cannot be used/u);
  await assert.rejects(run(['-C', dir, 'ls', '-lg']), /cannot be used/u);
  assert.equal(await run(['list', '-C', dir]), '0  other');
  assert.equal(await run(['count', '--all']), '4');
  assert.match(await run(['ls', '-a']), /\[global\] {2}global/u);
  await assert.rejects(run(['ls', '-ga']), /cannot be used/u);
  await assert.rejects(run(['del', '0!']), /Invalid task ID/u);
  await run(['del', '0', '1']);
  assert.equal(await run([]), '');
});

test('rm deletes multiple tasks atomically in the selected list', async t => {
  await fixture(t);
  await run(['add', 'local']);
  await run(['add', '-g', 'first']);
  await run(['add', '-g', 'second']);
  await assert.rejects(run(['rm', '-g', '0', '2']), /No task 2/u);
  await run(['rm', '-g', '0', '1']);
  assert.equal(await run(['ls', '-g']), '');
  assert.equal(await run([]), '0  local');
});

test('stdin, local timestamps, editing and moving', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('TZ', 'Asia/Kathmandu');
  await assert.rejects(run(['add'], '  \n'), /Empty task description/u);
  assert.equal(await run(['add', '-q', '-g', 'quiet']), '');
  await run(['del', '-g', '0']);
  await run(['add'], 'one\ntwo\r\n\n');
  assert.equal(await run(['find', 'TWO']), '0  one …');
  const task = JSON.parse(await run(['show', '0', '-j']));
  assert.equal(task.description, 'one\ntwo');
  assert.match(task.created, /\+05:45$/u);
  await run(['edit', '0', 'changed']);
  await run(['add', '-C', dir, 'occupied']);
  assert.equal(await run(['mv', '0', dir]), '1');
  assert.equal(await run(['count']), '0');
  const [moved] = JSON.parse(await run(['ls', '-aj']));
  assert.equal(moved.created, task.created);
  assert.equal(moved.description, 'changed');
  assert.equal(moved.id, '1');
});

test('base36 IDs accept uppercase input and reuse lowercase IDs', async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file);
  write(db, () => {
    for (let i = 0; i < 36; i++) {
      insert(db, null, String(i));
    }
  });
  assert.equal(await run(['-g', 'add', 'next']), '10');
  assert.match(await run(['show', '-g', 'A']), /^a {2}\[global\]/u);
  await run(['del', '-g', 'A']);
  assert.equal(await run(['add', '-g', 'again']), 'a');
  assert.equal(await run(['count', '-g']), '37');
});

test('completions selects the script for the current shell', async t => {
  const {setEnv} = await fixture(t);
  for (const shell of ['bash', 'zsh', 'fish']) {
    setEnv('SHELL', `/bin/${shell}`);
    const expected = await readFile(`completions/t.${shell}`, 'utf8');
    assert.equal(await run(['completions']), expected.replace(/\n$/u, ''));
  }
  setEnv('SHELL', 'unknown');
  await assert.rejects(run(['completions']), /Unsupported shell/u);
  setEnv('SHELL');
  await assert.rejects(run(['completions']), /SHELL is unset/u);
});

test('CLI entry point writes exact output and reports failures', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('SHELL', '/bin/fish');
  const cli = path.resolve('lib/cli.js');
  const options = {cwd: dir, encoding: 'utf8'} as const;
  const result = spawnSync(process.execPath, [cli, 'completions'], options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, await readFile('completions/t.fish', 'utf8'));
  assert.equal(result.stderr, '');
  const failure = spawnSync(process.execPath, [cli, 'show', '0'], options);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /No task 0/u);
});

test('edit creates and updates tasks only on success', async t => {
  const {dir, setEnv} = await fixture(t);
  const editor = path.join(dir, 'test editor.cjs');
  await writeFile(editor, `
    require('node:fs/promises').writeFile(process.argv.at(-1), process.env.EDIT_TEXT)
      .then(() => { process.exitCode = Number(process.env.EXIT_CODE); });
  `);
  setEnv('EDITOR', `"${process.execPath}" "${editor}"`);
  await run(['add', 'original']);
  setEnv('EDIT_TEXT', 'edited');
  setEnv('EXIT_CODE', '1');
  await assert.rejects(run(['edit']), /Editor failed/u);
  await assert.rejects(run(['edit', '0']), /Editor failed/u);
  assert.equal(await run([]), '0  original');
  setEnv('EXIT_CODE', '0');
  await run(['edit', '0']);
  assert.equal(await run([]), '0  edited');
  setEnv('EDIT_TEXT', '  ');
  await assert.rejects(run(['edit']), /Empty task description/u);
  setEnv('EDIT_TEXT', 'new task\n');
  assert.equal(await run(['edit']), '1');
  assert.equal(await run([]), '0  edited\n1  new task');
  assert.equal(await run(['edit', '-gj']), '"0"');
  assert.equal(await run(['ls', '-g']), '0  new task');
});

test('which resolves the database path without creating it', async t => {
  const {dir, file, setEnv} = await fixture(t);
  assert.equal(await run(['which']), file);
  setEnv('T_DATABASE', path.relative(process.cwd(), file));
  assert.equal(await run(['which', '-C', dir]), file);
  assert.equal(JSON.parse(await run(['which', '-gj'])), file);
  assert.deepEqual(await readdir(dir), []);
  setEnv('T_DATABASE', ':memory:');
  assert.equal(await run(['which']), ':memory:');
});

test('stored UTC timestamps use the local offset at each instant', async t => {
  const {file, setEnv} = await fixture(t);
  setEnv('TZ', 'America/Denver');
  using db = await openTasks(file);
  write(db, () => {
    insert(db, null, 'after', '2026-03-08T09:00:00.000Z');
    insert(db, null, 'before', '2026-03-08T08:59:59.999Z');
  });
  assert.equal(await run(['ls', '-lg']), [
    '1  2026-03-08T01:59:59-07:00  before',
    '0  2026-03-08T03:00:00-06:00  after',
  ].join('\n'));
});

test('piped task output stays plain even when color is forced', async t => {
  const {setEnv} = await fixture(t);
  setEnv('FORCE_COLOR', '1');
  assert.equal(await run(['add', '-g', 'example']), '0');
  assert.equal(await run(['ls', '-a']), '0  [global]  example');
  assert.equal(await run(['count', '-g']), '1');
  assert.equal(await run(['ls', '-g', '--ids']), '0');
});

test('Commander routes help and errors through supplied streams', async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const program = createProgram({stdout, stderr});
  program.outputHelp();
  assert.match(stdout.read().toString(), /Usage: t/u);
  assert.equal(stderr.read(), null);
  program.outputHelp({error: true});
  assert.match(stderr.read().toString(), /Usage: t/u);
  for (const command of program.commands) {
    command.exitOverride();
  }
  await assert.rejects(program.parseAsync(['ls', '--invalid'], {from: 'user'}));
  assert.match(stderr.read().toString(), /unknown option/u);
  assert.equal(stdout.read(), null);
});

test('moving within a list keeps the ID and rejects file destinations', async t => {
  const {file} = await fixture(t);
  await run(['add', 'first']);
  await run(['add', 'second']);
  await run(['rm', '0']);
  const before = await run(['ls', '-j']);
  assert.equal(await run(['mv', '1', '.']), '1');
  await assert.rejects(run(['mv', '1', file]), /Expected a directory/u);
  assert.equal(await run(['ls', '-j']), before);
});

test('an editor cannot overwrite a concurrent change', async t => {
  const {dir, setEnv} = await fixture(t);
  const editor = path.join(dir, 'concurrent.mjs');
  await writeFile(editor, `
    import {createProgram} from ${JSON.stringify(url.href)};
    await createProgram().parseAsync(['edit', '0', 'newer'], {from: 'user'});
  `);
  setEnv('EDITOR');
  setEnv('VISUAL', `"${process.execPath}" "${editor}"`);
  await run(['add', 'original']);
  await assert.rejects(
    createProgram().parseAsync(['edit', '0'], {from: 'user'}),
    /Task changed during editing/u
  );
  assert.equal(await run([]), '0  newer');
});

test('TTY output styles task IDs and keeps machine output plain', async t => {
  const {setEnv} = await fixture(t);
  setEnv('NO_COLOR');
  setEnv('NODE_DISABLE_COLORS');
  setEnv('FORCE_COLOR', '1');
  const stdout = Object.assign(new PassThrough(), {isTTY: true});
  const program = createProgram({stdout});
  assert.equal(program.configureOutput().getOutHasColors?.(), true);
  await program.parseAsync(['add', 'example'], {from: 'user'});
  assert.equal(stdout.read().toString(), '\x1B[36m0\x1B[39m\n');
  await createProgram({stdout}).parseAsync(['ls', '--ids'], {from: 'user'});
  assert.equal(stdout.read().toString(), '0\n');
  await createProgram({stdout}).parseAsync(['ls', '-j'], {from: 'user'});
  assert.equal(JSON.parse(stdout.read().toString())[0].id, '0');
});

test('find supports FTS5 expressions and tracks edits, moves and deletion', async t => {
  const {dir} = await fixture(t);
  await run(['add', 'Review parser']);
  await run(['add', '-g', 'Parser release notes']);
  await run(['add', '-C', dir, 'Review notes']);
  assert.equal(await run(['find', 'parse']), '');
  assert.equal(await run(['find', 'par* AND review']), '0  Review parser');
  assert.equal(await run(['find', '-g', '"release notes"']), '0  Parser release notes');
  assert.equal(await run(['find', '-C', dir, 'review NOT parser']), '0  Review notes');
  const all = JSON.parse(await run(['find', '-aj', 'parser OR notes']));
  assert.deepEqual(all.map((task: {description: string}) => task.description), [
    'Review parser',
    'Parser release notes',
    'Review notes',
  ]);
  await run(['edit', '0', 'Finish docs']);
  assert.equal(await run(['find', 'parser']), '');
  await run(['mv', '0', dir]);
  assert.equal(await run(['find', 'docs']), '');
  assert.equal(await run(['find', '-C', dir, 'docs']), '1  Finish docs');
  await run(['rm', '-C', dir, '1']);
  assert.equal(await run(['find', '-a', 'docs']), '');
  await assert.rejects(run(['find', '"unfinished']), /unterminated string/u);
});
