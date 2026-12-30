import {get, insert, list, openTasks, write} from '@cto.af/tasks';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {tmpdir} from 'node:os';

async function fixture(t: import('node:test').TestContext): Promise<{
  dir: string;
  env: NodeJS.ProcessEnv & {T_DATABASE: string};
  run(args: string[], input?: string, ok?: boolean): string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'tasks-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const env = {...process.env, T_DATABASE: path.join(dir, 'db'), TZ: 'Asia/Kathmandu'};
  function run(args: string[], input = '', ok = true): string {
    const result = spawnSync(process.execPath, ['lib/cli.js', ...args], {
      input,
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    return result.stdout.trimEnd();
  }
  return {dir, run, env};
}

test('each list allocates independent IDs and reuses gaps', async t => {
  const {dir, run} = await fixture(t);
  assert.equal(run(['add', 'first']), '0');
  assert.equal(run(['add', 'second']), '1');
  assert.equal(run(['add', '-g', 'global']), '0');
  assert.equal(run(['-C', dir, 'add', 'other']), '0');
  run(['del', '0', '9'], '', false);
  assert.equal(run(['count']), '2');
  run(['done', '0']);
  assert.equal(run(['add', '--', '-third']), '0');
  assert.equal(run([]), '1  second\n0  -third');
  assert.equal(run(['ls', '-g']), '0  global');
  const long = run(['ls', '-l', '-g']);
  assert.match(long, /^0 {2}\d{4}-.*global$/u);
  assert.equal(run(['ls', '-lg']), long);
  assert.equal(run(['ls', '-gl']), long);
  assert.equal(run(['find', '-lg', 'global']), long);
  assert.equal(run(['-lg', 'ls']), long);
  run(['del', '-a', '0'], '', false);
  run(['add', '-l', 'invalid'], '', false);
  run(['ls', '-ag'], '', false);
  run(['-C', dir, 'ls', '-lg'], '', false);
  assert.equal(run(['list', '-C', dir]), '0  other');
  assert.equal(run(['count', '--all']), '4');
  assert.match(run(['ls', '-a']), /\[global\] {2}global/u);
  run(['ls', '-ga'], '', false);
  run(['del', '0!'], '', false);
  run(['del', '0', '1']);
  assert.equal(run([]), '');
});

test('stdin, local timestamps, editing and moving', async t => {
  const {dir, run, env} = await fixture(t);
  run(['add'], '  \n', false);
  assert.equal(run(['add', '-q', '-g', 'quiet']), '');
  run(['del', '-g', '0']);
  run(['add'], 'one\ntwo\r\n\n');
  assert.equal(run(['find', 'TWO']), '0  one …');
  const task = JSON.parse(run(['show', '0', '-j']));
  assert.equal(task.description, 'one\ntwo');
  assert.match(task.created, /\+05:45$/u);
  using db = await openTasks(env.T_DATABASE);
  const stored = get(db, process.cwd(), 0);
  const instant = Temporal.Instant.from(stored.created);
  assert.equal(stored.created, instant.toString({fractionalSecondDigits: 3}));
  assert.equal(
    Temporal.Instant.from(task.created).toString(),
    instant.toString({fractionalSecondDigits: 0})
  );
  run(['edit', '0', 'changed']);
  run(['add', '-C', dir, 'occupied']);
  assert.equal(run(['mv', '0', dir]), '1');
  assert.equal(run(['count']), '0');
  const [moved] = JSON.parse(run(['ls', '-aj']));
  assert.equal(moved.created, task.created);
  assert.equal(moved.description, 'changed');
  assert.equal(moved.id, '1');
});

test('base36 and global uniqueness', async t => {
  const {run, env} = await fixture(t);
  using db = await openTasks(env.T_DATABASE);
  write(db, () => {
    for (let i = 0; i < 36; i++) {
      insert(db, null, String(i));
    }
  });
  assert.equal(run(['-g', 'add', 'next']), '10');
  assert.match(run(['show', '-g', 'A']), /^a {2}\[global\]/u);
  assert.throws(() => db.exec('INSERT INTO tasks SELECT * FROM tasks'));
  run(['del', '-g', 'A']);
  assert.equal(run(['add', '-g', 'again']), 'a');
  assert.equal(list(db, null).length, 37);
});

test('completions prints the exact shell script or fails on stderr', async t => {
  const {dir, env} = await fixture(t);
  const cli = path.resolve('lib/cli.js');
  for (const shell of ['bash', 'zsh', 'fish', 'unknown', '']) {
    const result = spawnSync(process.execPath, [cli, 'completions'], {
      cwd: dir,
      env: {...env, SHELL: shell ? `/bin/${shell}` : undefined},
      encoding: 'utf8',
    });
    if (!shell || shell === 'unknown') {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Unsupported shell/u);
    } else {
      const expected = await readFile(`completions/t.${shell}`, 'utf8');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected);
      assert.equal(result.stderr, '');
    }
  }
});

test('editor saves only on success and removes temporary files', async t => {
  const {dir, env, run} = await fixture(t);
  const editor = path.join(dir, 'editor.cjs');
  await writeFile(editor, `
    require('node:fs/promises').writeFile(process.argv[2], 'edited')
      .then(() => { process.exitCode = Number(process.env.EXIT_CODE); });
  `);
  env.EDITOR = `"${process.execPath}" "${editor}"`;
  env.TMPDIR = dir;
  env.TEMP = dir;
  run(['add', 'original']);
  const before = await readdir(dir);
  env.EXIT_CODE = '1';
  run(['edit', '0'], '', false);
  assert.equal(run([]), '0  original');
  assert.deepEqual(await readdir(dir), before);
  env.EXIT_CODE = '0';
  run(['edit', '0']);
  assert.equal(run([]), '0  edited');
  assert.deepEqual(await readdir(dir), before);
});

test('which resolves the database path without creating it', async t => {
  const {dir, env, run} = await fixture(t);
  const file = env.T_DATABASE;
  assert.equal(run(['which']), file);
  env.T_DATABASE = path.relative(process.cwd(), file);
  assert.equal(run(['which', '-C', dir]), file);
  assert.equal(JSON.parse(run(['which', '-gj'])), file);
  assert.deepEqual(await readdir(dir), []);
  env.T_DATABASE = ':memory:';
  assert.equal(run(['which']), ':memory:');
});

test('stored UTC timestamps use the local offset at each instant', async t => {
  const {env, run} = await fixture(t);
  env.TZ = 'America/Denver';
  using db = await openTasks(env.T_DATABASE);
  write(db, () => {
    insert(db, null, 'after', '2026-03-08T09:00:00.000Z');
    insert(db, null, 'before', '2026-03-08T08:59:59.999Z');
  });
  assert.equal(run(['ls', '-lg']), [
    '1  2026-03-08T01:59:59-07:00  before',
    '0  2026-03-08T03:00:00-06:00  after',
  ].join('\n'));
});

test('piped task output stays plain even when color is forced', async t => {
  const {env, run} = await fixture(t);
  env.FORCE_COLOR = '1';
  assert.equal(run(['add', '-g', 'example']), '0');
  assert.equal(run(['ls', '-a']), '0  [global]  example');
  assert.equal(run(['count', '-g']), '1');
  assert.equal(run(['ls', '-g', '--ids']), '0');
});
