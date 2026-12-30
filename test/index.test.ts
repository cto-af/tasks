import {ExpiredRevisionError, TaskError, TaskNotFoundError, Tasks, UnsupportedSchemaError, VersionConflictError, add, addMany, changes, count, databasePath, edit, find, get, list, move, openTasks, prune, remove, removeMany, revision, snapshot, watch} from '@cto.af/tasks';
import {insert, write} from '#storage';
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

test('count distinguishes empty, directory, global and all scopes', async () => {
  using db = await openTasks({file: ':memory:'});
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
  using db = await openTasks({file});
  write(db, () => insert(db, null, 'original'));
  const controller = new AbortController();
  using reader = await openTasks({file});
  const stream = watch(reader, null, {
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
  assert.deepEqual(events, [['rm', '0', 'original'], ['ad', '0', 'replacement']]);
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
    () => move(db, original, process.cwd()),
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
  move(writer, edited, dir);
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

test('watch follows writes during snapshot and replay without gaps', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks({file});
  await assert.rejects(watch(db, null, {initial: true, since: 0}).next(), /Cannot combine/u);
  for (const initial of [true, false]) {
    const start = revision(db);
    const options = initial ? {initial} : {since: start};
    write(db, () => insert(db, null, 'before'));
    const stream = watch(db, null, {
      ...options,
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
  using first = await openTasks({file, author: 'alice'});
  using second = await openTasks({file, author: 'bob'});
  write(first, () => insert(first, null, 'initial'));
  assert.throws(() => second.exec("UPDATE tasks SET author = 'bob'"), /immutable/u);
  second.exec("UPDATE tasks SET description = 'edited'");
  assert.equal(get(second, null, '0').author, 'alice');
  assert.deepEqual(changes(first, null, {since: 0}).map(e => e.actor), ['alice', 'bob']);
});

test('aborting during replay stops before the next buffered change', async t => {
  const {file} = await fixture(t);
  using db = await openTasks({file});
  write(db, () => {
    insert(db, null, 'first');
    insert(db, null, 'second');
  });
  const controller = new AbortController();
  const stream = watch(db, null, {since: 0, signal: controller.signal});
  assert.equal((await stream.next()).value.task.description, 'first');
  controller.abort();
  assert.equal((await stream.next()).done, true);
});

test('watch propagates polling errors from invalid JavaScript options', async () => {
  using db = await openTasks({file: ':memory:'});
  const stream = watch(db, null, {signal: Object.create(null)});
  await assert.rejects(stream.next(), {code: 'ERR_INVALID_ARG_TYPE'});
});

test('insert falls back to a v4 UUID on Node without randomUUIDv7', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import crypto from 'node:crypto';
    import {syncBuiltinESMExports} from 'node:module';
    crypto.randomUUIDv7 = undefined;
    syncBuiltinESMExports();
    const {add, openTasks} = await import('@cto.af/tasks');
    using db = await openTasks({file: ':memory:'});
    process.stdout.write(add(db, null, 'fallback').uuid);
  `], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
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
  move(db, get(db, null, '0'), '/other');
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

test('watch reports history lost between polls', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using db = await openTasks({file});
  using reader = await openTasks({file});
  const stream = watch(reader, null, {
    poll: 5,
    signal: t.signal,
    onReady() {
      write(db, () => insert(db, null, 'missed'));
      prune(db, {days: 0});
    },
  });
  await assert.rejects(stream.next(), ExpiredRevisionError);
});

test('public mutations commit independently and protect reviewed snapshots', async () => {
  using db = await openTasks({file: ':memory:'});
  const task = add(db, null, 'first\r\n');
  assert.equal(task.description, 'first');
  assert.deepEqual(task, get(db, null, '0'));
  const updated = edit(db, task, 'changed\n');
  assert.equal(updated.description, 'changed');
  assert.notEqual(updated.version, task.version);
  assert.throws(() => edit(db, task, 'stale'), /changed during editing/u);
  assert.throws(() => remove(db, null, task.id, {ifVersion: task.version}), /Version conflict/u);
  const moved = move(db, updated, process.cwd());
  assert.deepEqual(move(db, moved, process.cwd()), moved);
  const removed = remove(db, moved.cwd, moved.id, {ifVersion: moved.version});
  assert.deepEqual(removed, moved);
  const replacement = add(db, moved.cwd, 'replacement');
  assert.equal(replacement.id, moved.id);
  assert.throws(() => move(db, moved, process.cwd()), /changed before move/u);
  assert.throws(() => edit(db, moved, 'stale'), /changed during editing/u);
  assert.deepEqual(get(db, moved.cwd, moved.id), replacement);
  assert.equal(db.isTransaction, false);
});

test('public batch operations preserve order and roll back as a unit', async () => {
  using db = await openTasks({file: ':memory:'});
  assert.throws(() => addMany(db, null, ['first', ' ']), /Empty task/u);
  assert.equal(revision(db), 0);
  const tasks = addMany(db, null, ['first', 'second']);
  assert.throws(() => removeMany(db, null, ['0', '0']), /No task 0/u);
  assert.equal(revision(db), 2);
  assert.deepEqual(list(db, null), tasks);
  assert.deepEqual(removeMany(db, null, ['1', '0']), tasks.reverse());
  assert.equal(count(db, null), 0);
  assert.equal(db.isTransaction, false);
});

test('Tasks shares one connection across scoped and read-only views', async t => {
  const {dir} = await fixture(t);
  using tasks = await Tasks.open({file: ':memory:', author: 'alice'});
  const other = await tasks.directory(dir);
  const local = tasks.current.add('local');
  const global = tasks.global.add('global');
  assert.equal(local.cwd, process.cwd());
  assert.equal(global.cwd, null);
  assert.equal(global.id, local.id);
  assert.equal(other.count(), 0);
  assert.equal(tasks.all.count(), 2);
  assert.equal('remove' in tasks.all, false);
  assert.equal('get' in tasks.all, false);
  // @ts-expect-error The combined view must not expose mutations.
  assert.equal(tasks.all.add, undefined);
  assert.deepEqual(tasks.all.find('global'), [global]);
  assert.throws(() => other.edit(local, 'wrong scope'), /different list/u);
  using separate = await Tasks.open({file: ':memory:'});
  assert.throws(() => tasks.current.move(local, separate.global), /different Tasks/u);
  const moved = tasks.current.move(local, other);
  assert.equal(moved.author, 'alice');
  assert.equal(tasks.current.count(), 0);
  const returned = other.move(moved, tasks.global);
  assert.equal(returned.id, '1');
  assert.equal(returned.uuid, local.uuid);
  assert.deepEqual(tasks.global.list(), [returned, global]);
  assert.equal(tasks.revision(), 6);
  assert.equal(tasks.all.changes().length, 6);
  assert.equal(tasks.prune({days: 0, dryRun: true}), 6);
});

test('Tasks captures the opening directory and resolves relative paths from it', async t => {
  const {dir} = await fixture(t);
  const original = process.cwd();
  const opening = Tasks.open({file: ':memory:'});
  try {
    process.chdir(dir);
    using tasks = await opening;
    assert.equal(tasks.current.cwd, original);
    assert.equal((await tasks.directory('.')).cwd, original);
  } finally {
    process.chdir(original);
  }
});

test('disposing Tasks stops in-memory watchers and invalidates views', {timeout: 2000}, async () => {
  const tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.current;
  const task = view.add('one');
  const stream = view.watch({initial: true, poll: 5});
  assert.equal((await stream.next()).value.task.uuid, task.uuid);
  const pending = stream.next();
  view.edit(task, 'two');
  assert.equal((await pending).value.task.description, 'two');
  const idle = stream.next();
  tasks.close();
  tasks.close();
  assert.equal((await idle).done, true);
  assert.throws(() => view.list());
});

test('all mutations return complete immutable snapshots', async () => {
  using tasks = await Tasks.open({file: ':memory:', author: 'alice'});
  const project = tasks.current;
  const added = project.add('original');
  assert.deepEqual(added, project.get(added.id));
  assert.throws(() => {
    // @ts-expect-error Task descriptions are read-only.
    added.description = 'overwrite';
  }, TypeError);
  const edited = project.edit(added, 'updated');
  assert.deepEqual(edited, project.get(added.id));
  assert.equal(added.description, 'original');
  const moved = project.move(edited, tasks.global);
  assert.deepEqual(moved, tasks.global.get(moved.id));
  assert.equal(edited.cwd, project.cwd);
  const removed = tasks.global.remove(moved.id, {ifVersion: moved.version});
  assert.deepEqual(removed, moved);
  const batch = project.addMany(['first', 'second']);
  const deleted = project.removeMany(batch.map(task => task.id));
  assert.deepEqual(deleted, batch);
  assert.equal(tasks.all.count(), 0);
  for (const task of [added, edited, moved, removed, ...batch, ...deleted]) {
    assert.ok(Object.isFrozen(task));
  }
});

test('queries and change streams return frozen task snapshots', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const task = tasks.current.add('example');
  assert.ok(Object.isFrozen(tasks.current.get(task.id)));
  for (const results of [tasks.all.list(), tasks.current.find('example')]) {
    assert.deepEqual(results, [task]);
    assert.ok(Object.isFrozen(results[0]));
  }
  const stream = tasks.all.watch({initial: true});
  const initial = await stream.next();
  assert.ok(Object.isFrozen(initial.value.task));
  await stream.return(undefined);
  tasks.current.remove(task.id);
  const events = tasks.all.changes();
  assert.deepEqual(events.map(event => event.action), ['ad', 'rm']);
  for (const event of events) {
    assert.ok(Object.isFrozen(event.task));
    assert.deepEqual({...event.task}, {...task});
  }
});

test('task errors expose scope, versions and recovery details', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  for (const type of [
    TaskNotFoundError,
    VersionConflictError,
    UnsupportedSchemaError,
    ExpiredRevisionError,
  ]) {
    assert.ok(type.prototype instanceof TaskError);
  }
  const view = tasks.global;
  assert.throws(() => view.get('A'), {
    constructor: TaskNotFoundError,
    name: 'TaskNotFoundError',
    cwd: null,
    id: 'a',
    message: 'No task a in this list',
  });
  const original = view.add('first');
  const updated = view.edit(original, 'second');
  const conflict = {
    constructor: VersionConflictError,
    name: 'VersionConflictError',
    cwd: null,
    id: original.id,
    expected: original.version,
    actual: updated.version,
  };
  const guard = {ifVersion: original.version};
  assert.throws(() => view.remove(original.id, guard), conflict);
  assert.throws(() => view.edit(original, 'stale'), conflict);
  assert.throws(() => view.move(original, tasks.current), conflict);
  view.remove(updated.id);
  assert.throws(() => view.edit(original, 'deleted'), {...conflict, actual: null});
  tasks.prune({days: 0});
  assert.throws(() => view.changes({since: 0}), {
    constructor: ExpiredRevisionError,
    name: 'ExpiredRevisionError',
    since: 0,
    minimum: 3,
  });
});

test('named options preserve guards and reject obsolete positional calls', async t => {
  await fixture(t);
  using tasks = await Tasks.open({author: 'alice'});
  const view = tasks.current;
  const task = view.add('guarded');
  const guard = {ifVersion: task.version};
  assert.deepEqual(view.get(task.id, guard), task);
  assert.equal(view.changes({since: 0})[0]?.actor, 'alice');
  assert.equal(tasks.prune({dryRun: true}), 0);

  // @ts-expect-error A filename must be passed as a named option.
  await assert.rejects(openTasks(':memory:'), TypeError);
  // @ts-expect-error Never drop a positional version on delete.
  assert.throws(() => view.remove(task.id, 'stale'), TypeError);
  // @ts-expect-error A positional cursor must never replay the whole log.
  assert.throws(() => view.changes(1), TypeError);
  // @ts-expect-error Do not silently discard a positional dry-run flag.
  assert.throws(() => tasks.prune(undefined, true), TypeError);
  using db = await openTasks();
  // @ts-expect-error The database-level function also rejects positional flags.
  assert.throws(() => prune(db, undefined, true), TypeError);
  assert.deepEqual(view.list(), [task]);
  assert.equal(view.changes().length, 1);
});

test('base36 IDs round-trip through queries, mutations, errors and history', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.current;
  const rows = view.addMany(Array.from({length: 37}, (_, i) => `task ${i}`));
  assert.deepEqual(rows.slice(-2).map(task => task.id), ['z', '10']);
  assert.equal(view.get('10').description, 'task 36');
  assert.equal(view.get('00A').id, 'a');
  assert.equal(view.find('35')[0]?.id, 'z');
  assert.deepEqual(view.list(), rows);

  const edited = view.edit(view.get('Z'), 'edited');
  assert.equal(edited.id, 'z');
  assert.throws(() => view.remove('Z', {ifVersion: 'stale'}), {
    constructor: VersionConflictError,
    id: 'z',
  });
  const since = tasks.revision();
  const removed = view.removeMany(['10', 'Z']);
  assert.deepEqual(removed.map(task => task.id), ['10', 'z']);
  assert.deepEqual(view.changes({since}).map(e => e.task.id), ['10', 'z']);
  assert.equal(view.add('replacement').id, 'z');
  assert.equal(view.remove('Z').id, 'z');
});

test('invalid IDs cannot select or delete a different task', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.global;
  const task = view.add('keep');
  // @ts-expect-error Numeric IDs are ambiguous and rejected at runtime too.
  assert.throws(() => view.remove(0), TypeError);
  for (const id of ['', ' 0', '0!', '-1', '0.0']) {
    assert.throws(() => view.get(id), TypeError);
  }
  assert.throws(() => view.removeMany(['0', 'zzzzzzzzzzzz']), RangeError);
  assert.deepEqual(view.list(), [task]);
});

test('SQLite stores integer IDs for both tasks and history', async () => {
  using db = await openTasks({file: ':memory:'});
  addMany(db, null, Array.from({length: 11}, () => 'example'));
  assert.equal(get(db, null, 'A').id, 'a');
  const query = db.prepare(`SELECT id FROM tasks WHERE id = 10
    UNION ALL SELECT id FROM task_changes WHERE id = 10`);
  assert.deepEqual(query.all().map(row => row.id), [10, 10]);
});

test('snapshot guards reject stale and reused IDs even for no-op moves', async t => {
  const {file} = await fixture(t);
  using reader = await Tasks.open({file});
  using writer = await Tasks.open({file});
  const view = reader.current;
  const original = view.add('original');
  const updated = writer.current.edit(original.id, 'updated');
  const head = reader.revision();
  assert.throws(() => view.move(original, view), VersionConflictError);
  assert.throws(() => view.remove(original), VersionConflictError);
  const guard = {ifVersion: original.version};
  assert.throws(() => view.move(updated.id, view, guard), VersionConflictError);
  assert.throws(() => view.edit(updated.id, 'lost', guard), VersionConflictError);
  assert.throws(() => view.remove(updated, guard), VersionConflictError);
  assert.throws(() => reader.global.remove(updated), /different list/u);
  assert.deepEqual(view.move(updated, view), updated);
  assert.equal(reader.revision(), head);
  assert.deepEqual(view.remove(updated), updated);
  assert.throws(() => view.remove(updated), {
    constructor: VersionConflictError,
    actual: null,
  });
  const replacement = view.add('updated');
  assert.equal(replacement.id, updated.id);
  const wrongIdentity = {...replacement, uuid: updated.uuid};
  assert.throws(() => view.remove(wrongIdentity), VersionConflictError);
  assert.throws(() => view.move(wrongIdentity, view), VersionConflictError);
  assert.deepEqual(view.get(replacement.id), replacement);
});

test('batch removal accepts mixed references and rolls back on conflicts', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.global;
  const first = view.add('first');
  const second = view.add('second');
  const updated = view.edit(second, 'updated');
  const head = tasks.revision();
  assert.throws(() => view.removeMany([first, second]), VersionConflictError);
  assert.equal(tasks.revision(), head);
  assert.deepEqual(view.list(), [first, updated]);
  assert.deepEqual(view.find('first'), [first]);
  assert.deepEqual(view.removeMany([updated, first.id]), [updated, first]);
  assert.equal(view.count(), 0);
});

test('standalone watch shares its in-memory database and leaves it open', {timeout: 3000}, async t => {
  using db = await openTasks({file: ':memory:'});
  const task = add(db, null, 'parser');
  const options = {since: 0, poll: 5, signal: t.signal};
  const stream = watch(db, null, options);
  const replay = await stream.next();
  assert.deepEqual(replay.value, changes(db, null, options)[0]);
  add(db, process.cwd(), 'unrelated');
  const updated = edit(db, task, 'revised parser');
  const live = await stream.next();
  assert.equal(live.value.task.version, updated.version);
  await stream.return(undefined);
  assert.deepEqual(find(db, null, 'revised'), [updated]);
});

for (const memory of [true, false]) {
  const kind = memory ? 'in memory' : 'on disk';
  test(`scoped queries, replay and live events agree ${kind}`, {timeout: 5000}, async t => {
    const {dir, file} = await fixture(t);
    using tasks = await Tasks.open({file: memory ? ':memory:' : file});
    using writer = memory ? null : await Tasks.open({file});
    const other = await tasks.directory(dir);
    const lists = [tasks.current, tasks.global, other];
    tasks.current.add('before cursor');
    const since = tasks.revision();
    for (const view of lists) {
      view.add('matching');
    }
    const streams = [
      {view: tasks.current, actions: ['rm']},
      {view: tasks.global, actions: ['ad']},
      {view: other, actions: ['rm']},
      {view: tasks.all, actions: ['rm', 'ad', 'rm']},
    ].map(({view, actions}) => ({
      view,
      actions,
      stream: view.watch({since, poll: 5, signal: t.signal}),
    }));
    for (const {view, stream} of streams) {
      const matches = view.find('matching');
      assert.deepEqual(view.list({search: 'matching'}), matches);
      assert.equal(view.count(), view.list().length);
      const history = view.changes({since});
      const ids = history.map(event => event.task.uuid);
      assert.deepEqual(matches.map(task => task.uuid), ids);
      for (const event of history) {
        assert.deepEqual((await stream.next()).value, event);
      }
    }

    const cursor = tasks.revision();
    const source = writer ?? tasks;
    source.current.move('1', source.global);
    (await source.directory(dir)).remove('0');
    for (const {view, stream, actions} of streams) {
      const expected = view.changes({since: cursor});
      assert.deepEqual(expected.map(event => event.action), actions);
      for (const event of expected) {
        assert.deepEqual((await stream.next()).value, event);
      }
      await stream.return(undefined);
    }
  });
}

test('snapshots use list order and the database-wide cursor in every scope', async t => {
  const {dir} = await fixture(t);
  using tasks = await Tasks.open({file: ':memory:'});
  const other = await tasks.directory(dir);
  assert.deepEqual(tasks.all.snapshot(), {tasks: [], revision: 0});
  const local = tasks.current.add('parser');
  tasks.global.add('global');
  const moved = tasks.current.move(local, other);
  const head = tasks.revision();
  for (const view of [tasks.current, tasks.global, other, tasks.all]) {
    assert.deepEqual(view.snapshot(), {tasks: view.list(), revision: head});
  }
  assert.deepEqual(tasks.all.snapshot({search: 'parser'}), {
    tasks: [moved],
    revision: head,
  });
  tasks.prune({days: 0});
  assert.deepEqual(other.snapshot(), {tasks: [moved], revision: head});
  assert.deepEqual(tasks.current.snapshot(), {tasks: [], revision: head});
});

test('a concurrent commit during snapshot is delivered exactly once on resume', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using reader = await openTasks({file});
  reader.exec('PRAGMA journal_mode = WAL');
  using writer = await openTasks({file});
  const before = add(writer, null, 'before');
  const prepare = reader.prepare.bind(reader);
  // Commit after the revision read, just before the list query.
  const hook = t.mock.method(reader, 'prepare', (sql: string) => {
    if (sql.includes('SELECT tasks.*')) {
      edit(writer, before, 'after');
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
