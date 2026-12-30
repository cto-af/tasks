import {ExpiredRevisionError, changes, count, databasePath, get, insert, list, move, openTasks, prune, revision, watch, write} from '@cto.af/tasks';
import assert from 'node:assert/strict';
import envPaths from 'env-paths';
import {fixture} from './fixture.ts';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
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
    db.exec("INSERT INTO tasks (id, cwd, description, created, uuid) SELECT id, cwd, description, created, 'different' FROM tasks");
  }), /UNIQUE constraint failed/u);
  assert.deepEqual(list(db, undefined), []);
  assert.equal(write(db, () => insert(db, null, 'retry')), 0);
});

test('search index rolls back with tasks and handles reused IDs', async () => {
  using db = await openTasks(':memory:');
  write(db, () => insert(db, null, 'original'));
  assert.throws(() => write(db, () => {
    db.exec('DELETE FROM tasks');
    insert(db, null, 'temporary');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(list(db, null, 'temporary').length, 0);
  assert.equal(list(db, null, 'original').length, 1);
  write(db, () => {
    db.exec('DELETE FROM tasks');
    insert(db, null, 'replacement');
  });
  assert.equal(list(db, null, 'original').length, 0);
  assert.equal(list(db, null, 'replacement')[0]?.id, 0);
});

test('schema starts at four and newer versions are preserved', async t => {
  const {file} = await fixture(t);
  {
    using db = await openTasks(file);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 4);
    db.exec('PRAGMA user_version = 5');
  }
  const unsupported = /Unsupported task database schema version: 5/u;
  await assert.rejects(openTasks(file), unsupported);
  // A second open must still fail if the first left the version intact.
  await assert.rejects(openTasks(file), unsupported);
});

test('count distinguishes empty, directory, global and all scopes', async () => {
  using db = await openTasks(':memory:');
  assert.equal(count(db, undefined), 0);
  const cwd = process.cwd();
  write(db, () => {
    insert(db, cwd, 'first');
    insert(db, cwd, 'second');
    insert(db, null, 'global');
  });
  assert.equal(count(db, cwd), 2);
  assert.equal(count(db, path.join(cwd, 'other')), 0);
  assert.equal(count(db, null), 1);
  assert.equal(count(db, undefined), 3);
});

test('watch reports committed changes from another connection', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file);
  write(db, () => insert(db, null, 'original'));
  const controller = new AbortController();
  const stream = watch(null, {
    file,
    poll: 5,
    signal: AbortSignal.any([controller.signal, t.signal]),
    onReady() {
      write(db, () => {
        db.exec('DELETE FROM tasks');
        insert(db, null, 'replacement', '2026-01-01T00:00:00.000Z');
      });
    },
  });
  const events = [];
  for await (const {action, task} of stream) {
    events.push([action, task.id, task.description]);
    if (events.length === 2) {
      controller.abort();
    }
  }
  assert.deepEqual(events, [['rm', 0, 'original'], ['ad', 0, 'replacement']]);
});

test('UUIDs are immutable and stale snapshots cannot move tasks', async () => {
  using db = await openTasks(':memory:');
  write(db, () => insert(db, null, 'initial'));
  const original = get(db, null, 0);
  assert.match(original.uuid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
  assert.throws(() => db.exec("UPDATE tasks SET uuid = 'changed'"), /immutable/u);
  db.exec("UPDATE tasks SET description = 'edited'");
  db.exec("UPDATE tasks SET description = 'initial'");
  const current = get(db, null, 0);
  assert.equal(current.uuid, original.uuid);
  assert.notEqual(current.version, original.version);
  assert.throws(
    () => write(db, () => move(db, original, process.cwd())),
    /changed before move/u
  );
  assert.deepEqual(get(db, null, 0), current);
});

test('revisions persist snapshots, scopes and moves across connections', async t => {
  const {file, dir} = await fixture(t);
  using reader = await openTasks(file);
  assert.equal(revision(reader), 0);
  assert.throws(() => changes(reader, null, -1), /Invalid revision/u);
  using writer = await openTasks(file);
  write(writer, () => {
    insert(writer, null, 'first');
    writer.exec("UPDATE tasks SET description = 'second'");
    writer.exec("UPDATE tasks SET description = 'second'");
    assert.equal(revision(reader), 0);
  });
  const edited = get(reader, null, 0);
  assert.equal(revision(reader), 2);
  write(writer, () => move(writer, edited, dir));
  const moved = get(reader, dir, 0);
  write(writer, () => writer.exec('DELETE FROM tasks'));
  assert.equal(revision(reader), 5);
  using reopened = await openTasks(file);
  const events = changes(reopened, undefined, 0);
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
  assert.deepEqual(changes(reader, null, 1), events.slice(1, 3));
  assert.deepEqual(changes(reader, dir, 0), events.slice(3));
  assert.deepEqual(changes(reader, undefined, 5), []);
});

test('rolled-back writes leave no revisions or task snapshots', async () => {
  using db = await openTasks(':memory:');
  write(db, () => insert(db, null, 'original'));
  assert.throws(() => write(db, () => {
    db.exec("UPDATE tasks SET description = 'temporary'; DELETE FROM tasks");
    insert(db, null, 'replacement');
    throw new Error('abort');
  }), /abort/u);
  assert.equal(revision(db), 1);
  assert.equal(changes(db, undefined, 0).length, 1);
  assert.equal(get(db, null, 0).description, 'original');
});

test('watch follows writes during snapshot and replay without gaps', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file);
  await assert.rejects(watch(null, {file, initial: true, since: 0}).next(), /Cannot combine/u);
  for (const initial of [true, false]) {
    const start = revision(db);
    const options = initial ? {initial} : {since: start};
    write(db, () => insert(db, null, 'before'));
    const stream = watch(null, {
      ...options,
      file,
      poll: 5,
      signal: t.signal,
      onReady() {
        db.exec("UPDATE tasks SET description = 'after'");
      },
    });
    const events = [];
    for await (const {revision: rev, task} of stream) {
      events.push([rev, task.description]);
      if (task.description === 'after') {
        break;
      }
    }
    assert.deepEqual(events, [[start + 1, 'before'], [start + 2, 'after']]);
    db.exec('DELETE FROM tasks');
  }
});

test('writer identity is connection-local and authors are immutable', async t => {
  const {file} = await fixture(t);
  using first = await openTasks(file, 'alice');
  using second = await openTasks(file, 'bob');
  write(first, () => insert(first, null, 'initial'));
  assert.throws(() => second.exec("UPDATE tasks SET author = 'bob'"), /immutable/u);
  second.exec("UPDATE tasks SET description = 'edited'");
  assert.equal(get(second, null, 0).author, 'alice');
  assert.deepEqual(changes(first, null, 0).map(e => e.actor), ['alice', 'bob']);
});

test('aborting during replay stops before the next buffered change', async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file);
  write(db, () => {
    insert(db, null, 'first');
    insert(db, null, 'second');
  });
  const controller = new AbortController();
  const stream = watch(null, {file, since: 0, signal: controller.signal});
  assert.equal((await stream.next()).value.task.description, 'first');
  controller.abort();
  assert.equal((await stream.next()).done, true);
});

test('watch propagates polling errors from invalid JavaScript options', async () => {
  const stream = watch(null, {file: ':memory:', signal: Object.create(null)});
  await assert.rejects(stream.next(), {code: 'ERR_INVALID_ARG_TYPE'});
});

test('insert falls back to a v4 UUID on Node without randomUUIDv7', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import crypto from 'node:crypto';
    import {syncBuiltinESMExports} from 'node:module';
    crypto.randomUUIDv7 = undefined;
    syncBuiltinESMExports();
    const {get, insert, openTasks, write} = await import('@cto.af/tasks');
    using db = await openTasks(':memory:');
    const id = write(db, () => insert(db, null, 'fallback'));
    process.stdout.write(get(db, null, id).uuid);
  `], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});

test('full pruning keeps live snapshots and monotonic revisions', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file, 'alice');
  write(db, () => {
    insert(db, null, 'original');
    insert(db, null, 'removed');
  });
  db.exec("UPDATE tasks SET description = 'edited' WHERE id = 0");
  db.exec('DELETE FROM tasks WHERE id = 1');
  const [last] = changes(db, null, 2);
  assert.equal(prune(db, 0), 4);
  assert.equal(prune(db, 0), 0);
  assert.equal(revision(db), 4);
  assert.deepEqual(changes(db, null), []);
  assert.throws(() => changes(db, null, 3), {
    constructor: ExpiredRevisionError,
    since: 3,
    minimum: 4,
  });
  const stream = watch(null, {file, initial: true, signal: t.signal, poll: 5});
  assert.deepEqual((await stream.next()).value, {...last, action: 'ad'});
  write(db, () => move(db, get(db, null, 0), '/other'));
  assert.equal((await stream.next()).value.revision, 5);
  await stream.return(undefined);
  assert.equal(revision(db), 6);
  assert.equal(prune(db, 0), 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_baseline').get()?.n, 1);
  assert.equal(list(db, '/other', 'edited').length, 1);
  const all = watch(undefined, {file, initial: true, signal: t.signal});
  assert.equal((await all.next()).value.revision, 6);
  await all.return(undefined);
  db.exec('DELETE FROM tasks');
  assert.equal(prune(db, 0), 1);
  assert.deepEqual(db.prepare('SELECT * FROM task_baseline').all(), []);
});

test('watch reports history lost between polls', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks(file);
  const stream = watch(null, {
    file,
    poll: 5,
    signal: t.signal,
    onReady() {
      write(db, () => insert(db, null, 'missed'));
      prune(db, 0);
    },
  });
  await assert.rejects(stream.next(), ExpiredRevisionError);
});
