import {ExpiredRevisionError, TaskError, TaskList, TaskNotFoundError, TaskScopeError, Tasks, TasksClosedError, UnsupportedSchemaError, VersionConflictError, databasePath} from '@cto.af/tasks';
import {mkdir, rmdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
import envPaths from 'env-paths';
import {fixture} from './fixture.ts';
import path from 'node:path';
import {test} from 'node:test';
import timers from 'node:timers/promises';

test('only scoped views expose task operations', async () => {
  const api = await import('@cto.af/tasks');
  assert.deepEqual(Object.keys(api).sort(), [
    'ExpiredRevisionError',
    'TaskError',
    'TaskList',
    'TaskNotFoundError',
    'TaskScopeError',
    'Tasks',
    'TasksClosedError',
    'UnsupportedSchemaError',
    'VersionConflictError',
    'databasePath',
  ]);
});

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

test('count distinguishes empty, directory, global and all scopes', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  assert.equal(tasks.all.count(), 0);
  tasks.current.addMany(['first', 'second']);
  tasks.global.add('global');
  assert.equal(tasks.current.count(), 2);
  assert.equal((await tasks.directory('src')).count(), 0);
  assert.equal(tasks.global.count(), 1);
  assert.equal(tasks.all.count(), 3);
});

test('filtered counts match FTS5 lists in every scope', async t => {
  const {dir} = await fixture(t);
  using tasks = await Tasks.open({file: ':memory:'});
  const other = await tasks.directory(dir);
  tasks.current.addMany(['parser tests', 'parser parser', 'docs']);
  tasks.global.add('parser tests');
  other.add('parse tree');
  for (const view of [tasks.current, tasks.global, other, tasks.all]) {
    for (const search of ['par*', '"parser tests"', 'parser NOT tests', 'none']) {
      assert.equal(view.count({search}), view.list({search}).length);
    }
    assert.equal(view.count({}), view.count());
    assert.throws(() => view.count({search: '"'}), /unterminated/u);
  }
  assert.equal(tasks.current.count({search: 'parser'}), 2);
  assert.equal(tasks.all.count({search: 'parser'}), 3);
});

test('watch reports committed changes from another connection', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file});
  tasks.global.add('original');
  const controller = new AbortController();
  using reader = await Tasks.open({file});
  const stream = reader.global.watch({
    poll: 5,
    signal: AbortSignal.any([controller.signal, t.signal]),
    onReady() {
      tasks.global.remove('0');
      tasks.global.add('replacement');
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

test('watch validates options before iteration', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.all;
  // @ts-expect-error Initial state and replay are mutually exclusive.
  assert.throws(() => view.watch({initial: true, since: 0}), TypeError);
  // @ts-expect-error JavaScript callers may supply a nonboolean flag.
  assert.throws(() => view.watch({initial: 'true'}), TypeError);
  // @ts-expect-error Revisions must be numbers.
  assert.throws(() => view.watch({since: '0'}), TypeError);
  // @ts-expect-error Poll intervals must be numbers.
  assert.throws(() => view.watch({poll: '1'}), TypeError);
  // @ts-expect-error A non-callable callback is invalid.
  assert.throws(() => view.watch({onReady: false}), TypeError);
  // @ts-expect-error Even falsey values must be AbortSignals.
  assert.throws(() => view.watch({signal: null}), TypeError);
  for (const poll of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
    assert.throws(() => view.watch({poll}), RangeError);
  }
  for (const since of [-1, 0.5, NaN, Infinity, 2 ** 53]) {
    assert.throws(() => view.watch({since}), RangeError);
  }
  for (const poll of [1, 2147483647]) {
    await view.watch({initial: false, since: 0, poll}).return(undefined);
  }
});

test('watch signals readiness once and propagates polling failures', async t => {
  using tasks = await Tasks.open({file: ':memory:'});
  const ready = t.mock.fn();
  const failure = new Error('timer failed');
  t.mock.method(timers, 'setTimeout', () => Promise.reject(failure));
  const stream = tasks.current.watch({onReady: ready});
  assert.equal(ready.mock.callCount(), 0);
  await assert.rejects(stream.next(), failure);
  assert.equal(ready.mock.callCount(), 1);
});

test('watch follows writes during snapshot and replay without gaps', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file});
  for (const initial of [true, false]) {
    const start = tasks.revision();
    const options = initial ? {initial} : {since: start};
    tasks.global.add('before');
    const stream = tasks.global.watch({
      ...options,
      poll: 5,
      signal: t.signal,
      onReady() {
        tasks.global.edit('0', 'after');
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
    tasks.global.remove('0');
  }
});

test('aborting during replay stops before the next buffered change', async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file});
  tasks.global.addMany(['first', 'second']);
  const controller = new AbortController();
  const stream = tasks.global.watch({since: 0, signal: controller.signal});
  assert.equal((await stream.next()).value.task.description, 'first');
  controller.abort();
  assert.equal((await stream.next()).done, true);
});

test('new tasks receive UUIDv7 identifiers', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const {uuid} = tasks.current.add('example');
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});

test('watch reports history lost between polls', {timeout: 3000}, async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file});
  using reader = await Tasks.open({file});
  const stream = reader.global.watch({
    poll: 5,
    signal: t.signal,
    onReady() {
      tasks.global.add('missed');
      tasks.prune({days: 0});
    },
  });
  await assert.rejects(stream.next(), ExpiredRevisionError);
});

test('public mutations commit independently and protect reviewed snapshots', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const task = tasks.global.add('first\r\n');
  assert.equal(task.description, 'first');
  assert.deepEqual(task, tasks.global.get('0'));
  const updated = tasks.global.edit(task, 'changed\n');
  assert.equal(updated.description, 'changed');
  assert.notEqual(updated.version, task.version);
  assert.throws(() => tasks.global.edit(task, 'stale'), /changed during editing/u);
  assert.throws(() => tasks.global.remove(task.id, {ifVersion: task.version}), /Version conflict/u);
  const moved = tasks.global.move(updated, tasks.current);
  assert.deepEqual(tasks.current.move(moved, tasks.current), moved);
  const removed = tasks.current.remove(moved.id, {ifVersion: moved.version});
  assert.deepEqual(removed, moved);
  const replacement = tasks.current.add('replacement');
  assert.equal(replacement.id, moved.id);
  assert.throws(() => tasks.current.move(moved, tasks.current), /changed before move/u);
  assert.throws(() => tasks.current.edit(moved, 'stale'), /changed during editing/u);
  assert.deepEqual(tasks.current.get(moved.id), replacement);
});

test('public batch operations preserve order and roll back as a unit', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  assert.throws(() => tasks.global.addMany(['first', ' ']), TypeError);
  assert.equal(tasks.revision(), 0);
  const added = tasks.global.addMany(['first', 'second']);
  assert.throws(() => tasks.global.removeMany(['0', '0']), /No task 0/u);
  assert.equal(tasks.revision(), 2);
  assert.deepEqual(tasks.global.list(), added);
  assert.deepEqual(tasks.global.removeMany(['1', '0']), added.reverse());
  assert.equal(tasks.global.count(), 0);
});

test('views keep connections private and reject unregistered receivers', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  for (const view of [tasks.current, tasks.global, tasks.all]) {
    assert.deepEqual(Reflect.ownKeys(view), []);
    assert.equal('db' in view, false);
  }
  const owner: unknown = tasks;
  const destination: unknown = tasks.all;
  // @ts-expect-error A public Tasks instance is not an internal connection.
  assert.throws(() => new TaskList(owner, null), TypeError);
  const fake = Object.create(TaskList.prototype);
  assert.throws(() => fake.count(), TypeError);
  // @ts-expect-error The combined view cannot receive a move.
  assert.throws(() => tasks.current.move('0', destination), TaskScopeError);
});

test('Tasks shares one connection across scoped and read-only views', async t => {
  const {dir} = await fixture(t);
  using tasks = await Tasks.open({file: ':memory:', author: 'alice'});
  const other = await tasks.directory(dir);
  for (const view of [tasks.current, tasks.global, other]) {
    assert.ok(view instanceof TaskList);
    assert.ok(Object.isFrozen(view));
  }
  assert.equal(tasks.all instanceof TaskList, false);
  for (const name of [
    'count',
    'list',
    'snapshot',
    'find',
    'changes',
    'watch',
    'get',
    'tryGet',
    'add',
    'addMany',
    'edit',
    'remove',
    'removeMany',
    'move',
  ] as const) {
    assert.equal(typeof TaskList.prototype[name], 'function');
    assert.equal(tasks.current[name], TaskList.prototype[name]);
  }
  const local = tasks.current.add('local');
  const global = tasks.global.add('global');
  assert.equal(local.cwd, process.cwd());
  assert.equal(global.cwd, null);
  assert.equal(global.id, local.id);
  assert.equal(other.count(), 0);
  assert.equal(tasks.all.count(), 2);
  assert.equal('remove' in tasks.all, false);
  assert.equal('get' in tasks.all, false);
  assert.equal('tryGet' in tasks.all, false);
  // @ts-expect-error The combined view must not expose mutations.
  assert.equal(tasks.all.add, undefined);
  assert.deepEqual(tasks.all.find('global'), [global]);
  assert.throws(() => other.edit(local, 'wrong scope'), TaskScopeError);
  using separate = await Tasks.open({file: ':memory:'});
  assert.throws(
    () => tasks.current.move(local, separate.global),
    TaskScopeError
  );
  const copy: unknown = {...other};
  // @ts-expect-error A copied view does not belong to this connection.
  assert.throws(() => tasks.current.move(local, copy), /different Tasks/u);
  const moved = tasks.current.move(local, other);
  assert.equal(moved.author, 'alice');
  assert.equal(tasks.current.count(), 0);
  const returned = other.move(moved, tasks.global);
  assert.equal(returned.id, '1');
  assert.equal(returned.uuid, local.uuid);
  assert.deepEqual(tasks.global.list(), [returned, global]);
  assert.equal(tasks.revision(), 6);
  assert.equal(tasks.all.changes().changes.length, 6);
  assert.equal(tasks.prune({days: 0, dryRun: true}), 6);
});

test('Tasks caches each built-in view behind a getter', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  for (const name of ['current', 'global', 'all'] as const) {
    assert.equal(Object.hasOwn(tasks, name), false);
    const view = tasks[name];
    assert.equal(tasks[name], view);
    assert.equal(Reflect.set(tasks, name, undefined), false);
  }
});

test('listFor selects the stored scope even after directory deletion', async t => {
  const {dir} = await fixture(t);
  using tasks = await Tasks.open({file: ':memory:'});
  const project = path.join(dir, 'project');
  await mkdir(project);
  const other = await tasks.directory(project);
  const local = tasks.current.add('local');
  const global = tasks.global.add('global');
  other.add('remote');
  await rmdir(project);

  assert.equal(tasks.listFor(local), tasks.current);
  assert.equal(tasks.listFor(global), tasks.global);
  assert.throws(() => tasks.listFor({...local, cwd: 'relative'}), TypeError);
  const [task] = tasks.all.find('remote');
  assert.ok(task);
  const list = tasks.listFor(task);
  assert.equal(list.cwd, other.cwd);
  assert.deepEqual(list.get(task.id), task);
  const updated = list.edit(task, 'updated');
  assert.throws(() => tasks.listFor(task).remove(task), VersionConflictError);
  const moved = list.move(updated, tasks.global);
  const replacement = list.add('replacement');
  assert.equal(replacement.id, task.id);
  assert.throws(
    () => tasks.listFor(updated).remove(updated),
    VersionConflictError
  );
  assert.deepEqual(tasks.listFor(moved).remove(moved), moved);
  assert.deepEqual(other.list(), [replacement]);
  assert.deepEqual(tasks.current.list(), [local]);
  assert.deepEqual(tasks.global.list(), [global]);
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
  const unstarted = view.watch();
  const {all} = tasks;
  const idle = stream.next();
  tasks.close();
  tasks.close();
  assert.equal((await idle).done, true);
  assert.equal((await unstarted.next()).done, true);
  await assert.rejects(tasks.directory('.'), TasksClosedError);
  assert.throws(() => tasks.current, TasksClosedError);
  assert.throws(() => tasks.global, TasksClosedError);
  assert.throws(() => tasks.all, TasksClosedError);
  assert.throws(() => tasks.listFor(task), TasksClosedError);
  assert.throws(() => tasks.revision(), TasksClosedError);
  assert.throws(() => tasks.prune(), TasksClosedError);
  assert.throws(() => view.get(task.id), TasksClosedError);
  assert.throws(() => view.add('closed'), TasksClosedError);
  assert.throws(() => view.list(), TasksClosedError);
  assert.throws(() => all.count(), TasksClosedError);
  assert.throws(() => all.snapshot(), TasksClosedError);
  assert.throws(() => all.changes(), TasksClosedError);
  assert.throws(() => all.watch(), TasksClosedError);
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
  const {changes: events} = tasks.all.changes();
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
    TaskScopeError,
    TasksClosedError,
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
    message: 'Revision 0 expired (minimum 3).',
  });
});

test('unknown options cannot bypass version checks or prune history', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.current;
  const task = view.add('preserve me');
  const history = tasks.all.changes();
  const typo = {days: 0, dryrun: true};
  assert.throws(() => tasks.prune(typo), {
    name: 'TypeError',
    message: 'Unknown option: dryrun',
  });

  // Even a valid snapshot or a no-op move must not hide a misspelled guard.
  const bad = {ifVersion: task.version, ifVerison: 'stale'};
  const error = {name: 'TypeError', message: 'Unknown option: ifVerison'};
  assert.throws(() => view.get(task.id, bad), error);
  assert.throws(() => view.edit(task, 'overwrite', bad), error);
  assert.throws(() => view.move(task.id, view, bad), error);
  assert.throws(() => view.move(task, tasks.global, bad), error);
  assert.throws(() => view.remove(task.id, bad), error);
  // @ts-expect-error JavaScript callers may supply the wrong guard name.
  assert.throws(() => view.remove(task.id, {version: 'stale'}), /Unknown option: version/u);
  // @ts-expect-error Additions cannot take per-task author overrides.
  assert.throws(() => view.add('extra', {author: 'bob'}), TypeError);
  // @ts-expect-error Batch additions do not accept options either.
  assert.throws(() => view.addMany(['extra'], {author: 'bob'}), TypeError);
  // @ts-expect-error Batch guards must be passed as snapshots.
  assert.throws(() => view.removeMany([task.id], bad), TypeError);
  assert.deepEqual(tasks.all.list(), [task]);
  assert.deepEqual(tasks.all.changes(), history);
  assert.equal(tasks.revision(), 1);
});

test('each API accepts only its own named options', async () => {
  const options = {file: ':memory:', writer: 'alice'};
  await assert.rejects(Tasks.open(options), /Unknown option: writer/u);
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.all;
  const search = {search: 'example', limit: 10};
  assert.throws(() => view.count(search), /Unknown option: limit/u);
  assert.throws(() => view.list(search), /Unknown option: limit/u);
  assert.throws(() => view.snapshot(search), /Unknown option: limit/u);
  const replay = {since: 0, poll: 10};
  assert.throws(() => view.changes(replay), /Unknown option: poll/u);
  const watch = {since: 0, timeout: 1000};
  assert.throws(() => view.watch(watch), /Unknown option: timeout/u);
});

test('named options preserve guards and reject obsolete positional calls', async t => {
  await fixture(t);
  using tasks = await Tasks.open({author: 'alice'});
  const view = tasks.current;
  const task = view.add('guarded');
  const guard = {ifVersion: task.version};
  assert.deepEqual(view.get(task.id, guard), task);
  assert.equal(view.changes({since: 0}).changes[0]?.actor, 'alice');
  assert.equal(tasks.prune({dryRun: true}), 0);

  // @ts-expect-error A filename must be passed as a named option.
  await assert.rejects(Tasks.open(':memory:'), TypeError);
  // @ts-expect-error Never drop a positional version on delete.
  assert.throws(() => view.remove(task.id, 'stale'), TypeError);
  // @ts-expect-error A positional cursor must never replay the whole log.
  assert.throws(() => view.changes(1), TypeError);
  // @ts-expect-error Do not silently discard a positional dry-run flag.
  assert.throws(() => tasks.prune(undefined, true), TypeError);
  assert.deepEqual(view.list(), [task]);
  assert.equal(view.changes().changes.length, 1);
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
  assert.deepEqual(view.changes({since}).changes.map(e => e.task.id), ['10', 'z']);
  assert.equal(view.add('replacement').id, 'z');
  assert.equal(view.remove('Z').id, 'z');
});

test('tryGet returns undefined only for missing tasks', async () => {
  using tasks = await Tasks.open({file: ':memory:'});
  const view = tasks.current;
  view.addMany(Array.from({length: 11}, (_, i) => String(i)));
  const task = view.get('a');
  const guard = {ifVersion: task.version};
  assert.deepEqual(view.tryGet('A', guard), task);
  assert.ok(Object.isFrozen(view.tryGet('a')));
  assert.equal(tasks.global.tryGet('a'), undefined);
  view.edit(task, 'changed');
  assert.throws(() => view.tryGet('a', guard), VersionConflictError);
  view.remove('a');
  assert.equal(view.tryGet('a', guard), undefined);
  assert.throws(() => view.get('a'), TaskNotFoundError);
  assert.throws(() => view.tryGet('!'), TypeError);
  assert.throws(() => view.tryGet('z'.repeat(20)), RangeError);
  tasks.close();
  assert.throws(() => view.tryGet('a'), TasksClosedError);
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

test('scoped watch shares its in-memory database and leaves it open', {timeout: 3000}, async t => {
  using tasks = await Tasks.open({file: ':memory:'});
  const task = tasks.global.add('parser');
  const since = 0;
  const stream = tasks.global.watch({since, poll: 5, signal: t.signal});
  const replay = await stream.next();
  assert.deepEqual(replay.value, tasks.global.changes({since}).changes[0]);
  tasks.current.add('unrelated');
  const updated = tasks.global.edit(task, 'revised parser');
  const live = await stream.next();
  assert.equal(live.value.task.version, updated.version);
  await stream.return(undefined);
  assert.deepEqual(tasks.global.find('revised'), [updated]);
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
      const {changes: history} = view.changes({since});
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
      const {changes: expected} = view.changes({since: cursor});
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

test('restore uses retained history and never overwrites a reused ID', async () => {
  using tasks = await Tasks.open({file: ':memory:', author: 'tester'});
  const list = tasks.current;
  const original = list.remove(list.add('original'));
  assert.throws(() => tasks.global.restore(original), TaskScopeError);
  const restored = list.restore(original);
  assert.deepEqual({...restored}, {...original, version: restored.version});
  assert.notEqual(restored.version, original.version);
  assert.throws(() => list.restore(original), VersionConflictError);
  list.remove(restored);
  assert.throws(() => list.restore(original), VersionConflictError);
  const other = list.add('other');
  const again = list.restore(restored);
  assert.equal(again.id, '1');
  assert.equal(again.uuid, original.uuid);
  assert.deepEqual(list.get(original.id), other);
  assert.deepEqual(list.find('original'), [again]);
  const removed = tasks.global.remove(tasks.global.add('pruned'));
  tasks.prune({days: 0});
  assert.throws(() => tasks.global.restore(removed), VersionConflictError);
});
