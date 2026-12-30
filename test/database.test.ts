import {ExpiredRevisionError, Tasks, UnsupportedSchemaError} from '@cto.af/tasks';
import {addMany, changes, get, list, move, openTasks, prune, revision, snapshot, watch} from '#database';
import {insert, write} from '#storage';
import assert from 'node:assert/strict';
import {fixture} from './fixture.ts';
import {test} from 'node:test';

test('insert allocates independent IDs and stores UTC milliseconds', async () => {
  using db = await openTasks({file: ':memory:'});
  const cwd = process.cwd();
  write(db, () => {
    assert.equal(insert(db, null, 'global'), 0);
    assert.equal(insert(db, cwd, 'first'), 0);
    assert.equal(insert(db, cwd, 'second'), 1);
    db.prepare('DELETE FROM tasks WHERE cwd = ? AND id = 0').run(cwd);
    assert.equal(insert(db, cwd, 'replacement'), 0);
  });
  const stored = get(db, cwd, '0');
  assert.equal(stored.description, 'replacement');
  const instant = Temporal.Instant.from(stored.created);
  assert.equal(stored.created, instant.toString({fractionalSecondDigits: 3}));
  assert.equal(get(db, null, '0').description, 'global');
  assert.throws(() => get(db, null, 'a'), /No task a/u);
});

test('list filters by scope and breaks timestamp ties by insertion order', async () => {
  using db = await openTasks({file: ':memory:'});
  const cwd = process.cwd();
  const early = '2026-01-01T00:00:00.000Z';
  write(db, () => {
    insert(db, cwd, 'last', '2026-01-02T00:00:00.000Z');
    insert(db, cwd, 'first', early);
    insert(db, null, 'second', early);
  });
  assert.deepEqual(list(db, cwd).map(task => task.id), ['1', '0']);
  assert.deepEqual(list(db, null).map(task => task.description), ['second']);
  assert.deepEqual(list(db, undefined).map(task => task.description), [
    'first',
    'second',
    'last',
  ]);
});

test('duplicate global IDs roll back the entire write', async () => {
  using db = await openTasks({file: ':memory:'});
  assert.throws(() => write(db, () => {
    insert(db, null, 'global');
    db.exec("INSERT INTO tasks (id, cwd, description, created, uuid) SELECT id, cwd, description, created, 'different' FROM tasks");
  }), /UNIQUE constraint failed/u);
  assert.deepEqual(list(db, undefined), []);
  assert.equal(write(db, () => insert(db, null, 'retry')), 0);
});

test('search index rolls back with tasks and handles reused IDs', async () => {
  using db = await openTasks({file: ':memory:'});
  write(db, () => insert(db, null, 'original'));
  assert.throws(() => write(db, () => {
    db.exec('DELETE FROM tasks');
    insert(db, null, 'temporary');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(list(db, null, {search: 'temporary'}).length, 0);
  assert.equal(list(db, null, {search: 'original'}).length, 1);
  write(db, () => {
    db.exec('DELETE FROM tasks');
    insert(db, null, 'replacement');
  });
  assert.equal(list(db, null, {search: 'original'}).length, 0);
  assert.equal(list(db, null, {search: 'replacement'})[0]?.id, '0');
});

test('schema starts at four and newer versions are preserved', async t => {
  const {file} = await fixture(t);
  {
    using db = await openTasks({file});
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 4);
    db.exec('PRAGMA user_version = 5');
  }
  const unsupported = {
    constructor: UnsupportedSchemaError,
    name: 'UnsupportedSchemaError',
    message: 'Unsupported task database schema version: 5',
    actual: 5,
    supported: 4,
  };
  await assert.rejects(Tasks.open({file}), unsupported);
  // A second open must still fail if the first left the version intact.
  await assert.rejects(openTasks({file}), unsupported);
});

test('UUIDs are immutable and stale snapshots cannot move tasks', async () => {
  using db = await openTasks({file: ':memory:'});
  write(db, () => insert(db, null, 'initial'));
  const original = get(db, null, '0');
  assert.match(original.uuid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
  assert.throws(() => db.exec("UPDATE tasks SET uuid = 'changed'"), /immutable/u);
  db.exec("UPDATE tasks SET description = 'edited'");
  db.exec("UPDATE tasks SET description = 'initial'");
  const current = get(db, null, '0');
  assert.equal(current.uuid, original.uuid);
  assert.notEqual(current.version, original.version);
  assert.throws(
    () => move(db, {cwd: null, ref: original}, process.cwd()),
    /changed before move/u
  );
  assert.deepEqual(get(db, null, '0'), current);
});

test('revisions persist snapshots, scopes and moves across connections', async t => {
  const {file, dir} = await fixture(t);
  using reader = await openTasks({file});
  assert.equal(revision(reader), 0);
  assert.throws(() => changes(reader, null, {since: -1}), /Invalid revision/u);
  using writer = await openTasks({file});
  write(writer, () => {
    insert(writer, null, 'first');
    writer.exec("UPDATE tasks SET description = 'second'");
    writer.exec("UPDATE tasks SET description = 'second'");
    assert.equal(revision(reader), 0);
  });
  const edited = get(reader, null, '0');
  assert.equal(revision(reader), 2);
  move(writer, {cwd: null, ref: edited}, dir);
  const moved = get(reader, dir, '0');
  write(writer, () => writer.exec('DELETE FROM tasks'));
  assert.equal(revision(reader), 5);
  using reopened = await openTasks({file});
  const events = changes(reopened, undefined, {since: 0});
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
  assert.deepEqual(changes(reader, null, {since: 1}), events.slice(1, 3));
  assert.deepEqual(changes(reader, dir, {since: 0}), events.slice(3));
  assert.deepEqual(changes(reader, undefined, {since: 5}), []);
});

test('rolled-back writes leave no revisions or task snapshots', async () => {
  using db = await openTasks({file: ':memory:'});
  write(db, () => insert(db, null, 'original'));
  assert.throws(() => write(db, () => {
    db.exec("UPDATE tasks SET description = 'temporary'; DELETE FROM tasks");
    insert(db, null, 'replacement');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(revision(db), 1);
  assert.equal(changes(db, undefined, {since: 0}).length, 1);
  assert.equal(get(db, null, '0').description, 'original');
});

test('writer identity is connection-local and authors are immutable', async t => {
  const {file} = await fixture(t);
  using first = await openTasks({file, author: 'alice'});
  using second = await openTasks({file, author: 'bob'});
  write(first, () => insert(first, null, 'initial'));
  assert.throws(() => second.exec("UPDATE tasks SET author = 'bob'"), /immutable/u);
  second.exec("UPDATE tasks SET description = 'edited'");
  assert.equal(get(second, null, '0').author, 'alice');
  assert.deepEqual(changes(first, null, {since: 0}).map(e => e.actor), ['alice', 'bob']);
});

test('watch propagates polling errors from invalid JavaScript options', async () => {
  using db = await openTasks({file: ':memory:'});
  const stream = watch(db, null, {signal: Object.create(null)});
  await assert.rejects(stream.next(), {code: 'ERR_INVALID_ARG_TYPE'});
});

test('full pruning keeps live snapshots and monotonic revisions', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks({file, author: 'alice'});
  write(db, () => {
    insert(db, null, 'original');
    insert(db, null, 'removed');
  });
  db.exec("UPDATE tasks SET description = 'edited' WHERE id = 0");
  db.exec('DELETE FROM tasks WHERE id = 1');
  const [last] = changes(db, null, {since: 2});
  assert.equal(prune(db, {days: 0}), 4);
  assert.equal(prune(db, {days: 0}), 0);
  assert.equal(revision(db), 4);
  assert.deepEqual(changes(db, null), []);
  assert.throws(() => changes(db, null, {since: 3}), {
    constructor: ExpiredRevisionError,
    since: 3,
    minimum: 4,
  });
  const stream = watch(db, null, {initial: true, signal: t.signal, poll: 5});
  assert.deepEqual((await stream.next()).value, {...last, action: 'ad'});
  move(db, {cwd: null, ref: '0'}, '/other');
  assert.equal((await stream.next()).value.revision, 5);
  await stream.return(undefined);
  assert.equal(revision(db), 6);
  assert.equal(prune(db, {days: 0}), 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_baseline').get()?.n, 1);
  assert.equal(list(db, '/other', {search: 'edited'}).length, 1);
  const all = watch(db, undefined, {initial: true, signal: t.signal});
  assert.equal((await all.next()).value.revision, 6);
  await all.return(undefined);
  db.exec('DELETE FROM tasks');
  assert.equal(prune(db, {days: 0}), 1);
  assert.deepEqual(db.prepare('SELECT * FROM task_baseline').all(), []);
});

test('SQLite stores integer IDs for both tasks and history', async () => {
  using db = await openTasks({file: ':memory:'});
  addMany(db, null, Array.from({length: 11}, () => 'example'));
  assert.equal(get(db, null, 'A').id, 'a');
  const query = db.prepare(`SELECT id FROM tasks WHERE id = 10
    UNION ALL SELECT id FROM task_changes WHERE id = 10`);
  assert.deepEqual(query.all().map(row => row.id), [10, 10]);
});

test('a concurrent commit during snapshot is delivered exactly once on resume', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using reader = await openTasks({file});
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
  const result = snapshot(reader, null);
  hook.mock.restore();
  assert.deepEqual(result, {tasks: [before], revision: 1});
  assert.equal(reader.isTransaction, false);
  const options = {since: result.revision, signal: t.signal};
  const events = changes(reader, null, options);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.task.description, 'after');
  const stream = watch(reader, null, options);
  assert.deepEqual((await stream.next()).value, events[0]);
  await stream.return(undefined);
});

test('snapshot releases its savepoint on failure and respects outer transactions', async () => {
  using db = await openTasks({file: ':memory:'});
  assert.throws(() => snapshot(db, null, {search: '"'}), /unterminated/u);
  assert.equal(db.isTransaction, false);
  db.exec('BEGIN');
  insert(db, null, 'temporary');
  assert.equal(snapshot(db, null).revision, 1);
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  assert.deepEqual(snapshot(db, null), {tasks: [], revision: 0});
});
