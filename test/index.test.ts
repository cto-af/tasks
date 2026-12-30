import {databasePath, get, insert, list, openTasks, write} from '@cto.af/tasks';
import assert from 'node:assert/strict';
import envPaths from 'env-paths';
import path from 'node:path';
import {test} from 'node:test';

test('databasePath resolves relative paths and preserves :memory:', t => {
  const previous = process.env.T_DATABASE;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.T_DATABASE;
    } else {
      process.env.T_DATABASE = previous;
    }
  });
  delete process.env.T_DATABASE;
  const {data} = envPaths('@cto.af');
  assert.equal(databasePath(), path.join(data, 'tasks', 'tasks.db'));
  process.env.T_DATABASE = 'tasks.db';
  assert.equal(databasePath(), path.resolve('tasks.db'));
  process.env.T_DATABASE = ':memory:';
  assert.equal(databasePath(), ':memory:');
});

test('insert allocates independent IDs and stores UTC milliseconds', async () => {
  using db = await openTasks(':memory:');
  const cwd = process.cwd();
  write(db, () => {
    assert.equal(insert(db, null, 'global'), 0);
    assert.equal(insert(db, cwd, 'first'), 0);
    assert.equal(insert(db, cwd, 'second'), 1);
    db.prepare('DELETE FROM tasks WHERE cwd = ? AND id = 0').run(cwd);
    assert.equal(insert(db, cwd, 'replacement'), 0);
  });
  const stored = get(db, cwd, 0);
  assert.equal(stored.description, 'replacement');
  const instant = Temporal.Instant.from(stored.created);
  assert.equal(stored.created, instant.toString({fractionalSecondDigits: 3}));
  assert.equal(get(db, null, 0).description, 'global');
  assert.throws(() => get(db, null, 10), /No task a/u);
});

test('list filters by scope and breaks timestamp ties by insertion order', async () => {
  using db = await openTasks(':memory:');
  const cwd = process.cwd();
  const early = '2026-01-01T00:00:00.000Z';
  write(db, () => {
    insert(db, cwd, 'last', '2026-01-02T00:00:00.000Z');
    insert(db, cwd, 'first', early);
    insert(db, null, 'second', early);
  });
  assert.deepEqual(list(db, cwd).map(task => task.id), [1, 0]);
  assert.deepEqual(list(db, null).map(task => task.description), ['second']);
  assert.deepEqual(list(db, undefined).map(task => task.description), [
    'first',
    'second',
    'last',
  ]);
});

test('duplicate global IDs roll back the entire write', async () => {
  using db = await openTasks(':memory:');
  assert.throws(() => write(db, () => {
    insert(db, null, 'global');
    db.exec('INSERT INTO tasks SELECT * FROM tasks');
  }), /UNIQUE constraint failed/u);
  assert.deepEqual(list(db, undefined), []);
  assert.equal(write(db, () => insert(db, null, 'retry')), 0);
});
