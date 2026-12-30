import {get, insert, list, openTasks, write} from '@cto.af/tasks';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {tmpdir} from 'node:os';

function fixture(t: import('node:test').TestContext): {
  dir: string;
  env: {T_DATABASE: string};
  run(args: string[], input?: string, ok?: boolean): string;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'tasks-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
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

test('each list allocates independent IDs and reuses gaps', t => {
  const {dir, run} = fixture(t);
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

test('stdin, local timestamps, editing and moving', t => {
  const {dir, run, env} = fixture(t);
  run(['add'], '  \n', false);
  assert.equal(run(['add', '-q', '-g', 'quiet']), '');
  run(['del', '-g', '0']);
  run(['add'], 'one\ntwo\r\n\n');
  assert.equal(run(['find', 'TWO']), '0  one …');
  const task = JSON.parse(run(['show', '0', '-j']));
  assert.equal(task.description, 'one\ntwo');
  assert.match(task.created, /\+05:45$/u);
  using db = openTasks(env.T_DATABASE);
  const stored = get(db, process.cwd(), 0);
  assert.equal(stored.created, new Date(task.created).toISOString());
  run(['edit', '0', 'changed']);
  run(['add', '-C', dir, 'occupied']);
  assert.equal(run(['mv', '0', dir]), '1');
  assert.equal(run(['count']), '0');
  const [moved] = JSON.parse(run(['ls', '-aj']));
  assert.equal(moved.created, task.created);
  assert.equal(moved.description, 'changed');
  assert.equal(moved.id, '1');
});

test('base36 and global uniqueness', t => {
  const {run, env} = fixture(t);
  using db = openTasks(env.T_DATABASE);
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

test('completions prints the exact shell script or fails on stderr', t => {
  const {dir, env} = fixture(t);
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
      const expected = readFileSync(`completions/t.${shell}`, 'utf8');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected);
      assert.equal(result.stderr, '');
    }
  }
});
