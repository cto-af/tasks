import {Connection, Query} from '#query';
import {ExpiredRevisionError, TaskList, Tasks, UnsupportedSchemaError} from '@cto.af/tasks';
import {insert, openTaskDatabase, write} from '#storage';
import assert from 'node:assert/strict';
import {copyFile} from 'node:fs/promises';
import {fixture} from './fixture.ts';
import {test} from 'node:test';

test('add allocates independent IDs and stores UTC milliseconds', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  assert.equal(tasks.global.add('global').id, '0');
  assert.equal(tasks.current.add('first').id, '0');
  assert.equal(tasks.current.add('second').id, '1');
  tasks.current.remove('0');
  const stored = tasks.current.add('replacement');
  assert.equal(stored.id, '0');
  assert.equal(stored.description, 'replacement');
  const instant = Temporal.Instant.from(stored.created);
  assert.equal(stored.created, instant.toString({fractionalSecondDigits: 3}));
  assert.equal(tasks.global.get('0').description, 'global');
  assert.throws(() => tasks.global.get('a'), /No task a/u);
});

test('list filters by scope and breaks timestamp ties by insertion order', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const current = new TaskList(connection, process.cwd());
  const global = new TaskList(connection, null);
  const all = new Query(connection, undefined);
  const cwd = process.cwd();
  const early = '2026-01-01T00:00:00.000Z';
  write(db, () => {
    insert(db, cwd, 'last', '2026-01-02T00:00:00.000Z');
    insert(db, cwd, 'first', early);
    insert(db, null, 'second', early);
  });
  assert.deepEqual(current.list().map(task => task.id), ['1', '0']);
  assert.deepEqual(global.list().map(task => task.description), ['second']);
  assert.deepEqual(all.list().map(task => task.description), [
    'first',
    'second',
    'last',
  ]);
});

test('duplicate global IDs roll back the entire write', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const global = new TaskList(connection, null);
  assert.throws(() => write(db, () => {
    insert(db, null, 'global');
    db.exec("INSERT INTO tasks (id, cwd, description, created, uuid) SELECT id, cwd, description, created, 'different' FROM tasks");
  }), /UNIQUE constraint failed/u);
  assert.deepEqual(global.list(), []);
  assert.equal(global.add('retry').id, '0');
});

test('search index rolls back with tasks and handles reused IDs', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const global = new TaskList(connection, null);
  global.add('original');
  assert.throws(() => write(db, () => {
    db.exec('DELETE FROM tasks');
    insert(db, null, 'temporary');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(global.list({search: 'temporary'}).length, 0);
  assert.equal(global.list({search: 'original'}).length, 1);
  global.remove('0');
  global.add('replacement');
  assert.equal(global.list({search: 'original'}).length, 0);
  assert.equal(global.list({search: 'replacement'})[0]?.id, '0');
});

test('version zero fixture matches the schema and replays its history', async t => {
  const {file} = await fixture(t);
  await copyFile('test/fixtures/0.db', file);
  {
    using db = await openTaskDatabase({file});
    using fresh = await openTaskDatabase({file: ':memory:'});
    const schema = `
      SELECT name, sql FROM sqlite_schema
      WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB 'task_search_*'
      ORDER BY name
    `;
    assert.deepEqual(db.prepare(schema).all(), fresh.prepare(schema).all());
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    db.exec("INSERT INTO task_search(task_search, rank) VALUES ('integrity-check', 1)");
  }
  using tasks = await Tasks.open({file});
  const live = tasks.all.list();
  assert.equal(live.length, 100);
  assert.equal(tasks.global.count(), 20);
  assert.equal(new Set(live.map(task => task.cwd)).size, 5);
  assert.equal(tasks.all.find('archive').length, 5);

  const {changes} = tasks.all.changes({since: 0});
  assert.equal(changes.length, 119);
  const replay = new Map();
  for (const {action, task} of changes) {
    if (action === 'rm') {
      assert.ok(replay.delete(task.uuid));
    } else {
      assert.equal(replay.has(task.uuid), action === 'ed');
      replay.set(task.uuid, task);
    }
  }
  assert.deepEqual(replay, new Map(live.map(task => [task.uuid, {...task}])));
});

test('reject an unrelated unversioned database', async t => {
  const {file} = await fixture(t);
  {
    using db = await openTaskDatabase({file});
    db.exec('DROP TABLE tasks');
  }
  await assert.rejects(openTaskDatabase({file}), /Not a task database/u);
});

test('schema starts at zero and newer versions are preserved', async t => {
  const {file} = await fixture(t);
  {
    using db = await openTaskDatabase({file});
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 0);
    db.exec('PRAGMA user_version = 1');
  }
  const unsupported = {
    constructor: UnsupportedSchemaError,
    name: 'UnsupportedSchemaError',
    message: 'Unsupported task database schema version: 1',
    actual: 1,
    supported: 0,
  };
  await assert.rejects(Tasks.open({file}), unsupported);
  // A second open must still fail if the first left the version intact.
  await assert.rejects(openTaskDatabase({file}), unsupported);
});

test('UUIDs are immutable and stale snapshots cannot move tasks', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const current = new TaskList(connection, process.cwd());
  const global = new TaskList(connection, null);
  const original = global.add('initial');
  assert.match(original.uuid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
  assert.throws(() => db.exec("UPDATE tasks SET uuid = 'changed'"), /immutable/u);
  db.exec("UPDATE tasks SET description = 'edited'");
  db.exec("UPDATE tasks SET description = 'initial'");
  const updated = global.get('0');
  assert.equal(updated.uuid, original.uuid);
  assert.notEqual(updated.version, original.version);
  assert.throws(
    () => global.move(original, current),
    /changed before move/u
  );
  assert.deepEqual(global.get('0'), updated);
});

test('revisions persist snapshots, scopes and moves across connections', async t => {
  const {file, dir} = await fixture(t);
  using reader = await Tasks.open({file});
  const other = await reader.directory(dir);
  assert.equal(reader.revision(), 0);
  assert.throws(() => reader.global.changes({since: -1}), /Invalid revision/u);
  using writer = await openTaskDatabase({file});
  write(writer, () => {
    insert(writer, null, 'first');
    writer.exec("UPDATE tasks SET description = 'second'");
    writer.exec("UPDATE tasks SET description = 'second'");
    assert.equal(reader.revision(), 0);
  });
  const edited = reader.global.get('0');
  assert.equal(reader.revision(), 2);
  reader.global.move(edited, other);
  const moved = other.get('0');
  other.remove(moved);
  assert.equal(reader.revision(), 5);
  using reopened = await Tasks.open({file});
  const {changes: events} = reopened.all.changes({since: 0});
  const records = events.map(e => [e.revision, e.action, e.task.description]);
  assert.deepEqual(records, [
    [1, 'ad', 'first'],
    [2, 'ed', 'second'],
    [3, 'rm', 'second'],
    [4, 'ad', 'second'],
    [5, 'rm', 'second'],
  ]);
  for (const event of events) {
    assert.equal(event.task.uuid, edited.uuid);
    assert.match(event.changed, /\.\d{3}Z$/u);
  }
  assert.notEqual(events[0]?.task.version, edited.version);
  assert.equal(events[1]?.task.version, edited.version);
  assert.equal(events[2]?.task.version, edited.version);
  assert.equal(events[3]?.task.version, moved.version);
  assert.equal(events[4]?.task.version, moved.version);
  assert.deepEqual(reader.global.changes({since: 1}), {
    changes: events.slice(1, 3),
    revision: 5,
  });
  assert.deepEqual(other.changes({since: 0}).changes, events.slice(3));
  assert.deepEqual(reader.all.changes({since: 5}), {changes: [], revision: 5});
});

test('rolled-back writes leave no revisions or task snapshots', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const global = new TaskList(connection, null);
  const all = new Query(connection, undefined);
  global.add('original');
  assert.throws(() => write(db, () => {
    db.exec("UPDATE tasks SET description = 'temporary'; DELETE FROM tasks");
    insert(db, null, 'replacement');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(all.snapshot().revision, 1);
  assert.equal(all.changes({since: 0}).changes.length, 1);
  assert.equal(global.get('0').description, 'original');
});

test('writer identity is connection-local and authors are immutable', async t => {
  const {file} = await fixture(t);
  using first = await Tasks.open({file, author: 'alice'});
  using second = await openTaskDatabase({file, author: 'bob'});
  first.global.add('initial');
  assert.throws(() => second.exec("UPDATE tasks SET author = 'bob'"), /immutable/u);
  second.exec("UPDATE tasks SET description = 'edited'");
  assert.equal(first.global.get('0').author, 'alice');
  assert.deepEqual(first.global.changes({since: 0}).changes.map(e => e.actor), ['alice', 'bob']);
});

test('full pruning keeps live snapshots and monotonic revisions', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file, author: 'alice'});
  using db = await openTaskDatabase({file});
  const {global, current} = tasks;
  global.addMany(['original', 'removed']);
  global.edit('0', 'edited');
  global.remove('1');
  const {changes: [last]} = global.changes({since: 2});
  assert.equal(tasks.prune({days: 0}), 4);
  assert.equal(tasks.prune({days: 0}), 0);
  assert.equal(tasks.revision(), 4);
  assert.deepEqual(global.changes(), {changes: [], revision: 4});
  assert.throws(() => global.changes({since: 3}), {
    constructor: ExpiredRevisionError,
    since: 3,
    minimum: 4,
  });
  const stream = global.watch({initial: true, signal: t.signal, poll: 5});
  assert.deepEqual((await stream.next()).value, {...last, action: 'ad'});
  global.move('0', current);
  assert.equal((await stream.next()).value.revision, 5);
  await stream.return(undefined);
  assert.equal(tasks.revision(), 6);
  assert.equal(tasks.prune({days: 0}), 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_baseline').get()?.n, 1);
  assert.equal(current.find('edited').length, 1);
  const all = tasks.all.watch({initial: true, signal: t.signal});
  assert.equal((await all.next()).value.revision, 6);
  await all.return(undefined);
  current.remove('0');
  assert.equal(tasks.prune({days: 0}), 1);
  assert.deepEqual(db.prepare('SELECT * FROM task_baseline').all(), []);
});

test('SQLite stores integer IDs for both tasks and history', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const global = new TaskList(connection, null);
  global.addMany(Array.from({length: 11}, () => 'example'));
  assert.equal(global.get('A').id, 'a');
  const query = db.prepare(`SELECT id FROM tasks WHERE id = 10
    UNION ALL SELECT id FROM task_changes WHERE id = 10`);
  assert.deepEqual(query.all().map(row => row.id), [10, 10]);
});

test('a concurrent commit during snapshot is delivered exactly once on resume', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using reader = await openTaskDatabase({file});
  const connection = new Connection(reader, t.signal);
  const global = new TaskList(connection, null);
  reader.exec('PRAGMA journal_mode = WAL');
  using writer = await Tasks.open({file});
  const before = writer.global.add('before');
  const prepare = reader.prepare.bind(reader);
  // Commit after the revision read, just before the list query.
  const hook = t.mock.method(reader, 'prepare', (sql: string) => {
    if (sql.includes('SELECT tasks.*')) {
      writer.global.edit(before, 'after');
    }
    return prepare(sql);
  });
  const result = global.snapshot();
  hook.mock.restore();
  assert.deepEqual(result, {tasks: [before], revision: 1});
  assert.equal(reader.isTransaction, false);
  const options = {since: result.revision, signal: t.signal};
  const {changes: events} = global.changes({since: options.since});
  assert.equal(events.length, 1);
  assert.equal(events[0]?.task.description, 'after');
  const stream = global.watch(options);
  assert.deepEqual((await stream.next()).value, events[0]);
  await stream.return(undefined);
});

test('empty scoped replay returns a cursor that excludes a concurrent commit', async t => {
  const {file} = await fixture(t);
  using reader = await openTaskDatabase({file});
  reader.exec('PRAGMA journal_mode = WAL');
  const connection = new Connection(reader, t.signal);
  const global = new TaskList(connection, null);
  using writer = await Tasks.open({file});
  writer.current.add('unrelated');
  const prepare = reader.prepare.bind(reader);
  // Commit after reading the database head but before selecting changes.
  const hook = t.mock.method(reader, 'prepare', (sql: string) => {
    if (sql.includes('SELECT * FROM task_changes')) {
      writer.global.add('concurrent');
    }
    return prepare(sql);
  });
  const first = global.changes({since: 0});
  hook.mock.restore();
  assert.deepEqual(first, {changes: [], revision: 1});
  assert.equal(reader.isTransaction, false);
  writer.current.add('also unrelated');
  const next = global.changes({since: first.revision});
  assert.equal(next.revision, 3);
  assert.deepEqual(next.changes.map(e => e.revision), [2]);
  assert.equal(next.changes[0]?.task.description, 'concurrent');
  assert.deepEqual(global.changes({since: next.revision}), {
    changes: [],
    revision: 3,
  });
});

test('snapshot releases its savepoint on failure and respects outer transactions', async t => {
  using db = await openTaskDatabase({file: ':memory:'});
  const connection = new Connection(db, t.signal);
  const global = new TaskList(connection, null);
  assert.throws(() => global.snapshot({search: '"'}), /unterminated/u);
  assert.equal(db.isTransaction, false);
  db.exec('BEGIN');
  insert(db, null, 'temporary');
  assert.equal(global.snapshot().revision, 1);
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  assert.deepEqual(global.snapshot(), {tasks: [], revision: 0});
});
