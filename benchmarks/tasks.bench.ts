import {add, changes, count, edit as editTask, get, list, move, openTasks, remove, revision, snapshot, watch} from '@cto.af/tasks';
import {after, bench} from 'node:bench';
import {batch, measure} from '@cto.af/bench';
import {mkdtemp, rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {backup} from 'node:sqlite';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {write} from '#storage';

const dir = await mkdtemp(path.join(tmpdir(), 'tasks-bench-'));
after(() => rm(dir, {recursive: true, force: true}));

const dense = path.resolve('dense');
const gap = path.resolve('gap');

for (const size of [10, 1000]) {
  const db = await openTasks({file: ':memory:', author: 'benchmark'});
  after(() => db.close());

  // Seed equal-sized lists without measuring setup or repeated ID scans.
  const seed = db.prepare(`INSERT INTO tasks (cwd, id, created, description, uuid, author)
    VALUES (?, ?, ?, ?, ?, task_actor())`);
  write(db, () => {
    for (let id = 0; id < size; id++) {
      const created = Temporal.Instant.fromEpochMilliseconds(id).toString({
        fractionalSecondDigits: 3,
      });
      for (const cwd of [dense, gap, null]) {
        seed.run(cwd, cwd === gap && id > 0 ? id + 1 : id, created, `Task ${id}`, randomUUID());
      }
    }
  });

  const head = revision(db);
  const lastId = (size - 1).toString(36);
  const file = path.join(dir, `${size}.db`);
  await backup(db, file);

  // Reset history outside the timed batch. Each operation still commits.
  const reset = db.prepare('DELETE FROM task_changes WHERE revision > ?');
  function mutation(name: string, fn: () => unknown, runs: number): void {
    const sample = batch(fn, runs);
    bench(`${name} / ${size}`, b => {
      sample(b);
      reset.run(head);
    });
  }

  function edit(): string {
    const task = get(db, dense, '0');
    const text = task.description === 'Task 0' ? 'Edited' : 'Task 0';
    return editTask(db, task, text).version;
  }

  function roundTrip(): string {
    const moved = move(db, get(db, dense, '0'), gap);
    return move(db, moved, dense).id;
  }

  // Stop after the initial snapshot, without waiting for a poll.
  async function watchInitial(): Promise<number> {
    let seen = 0;
    using reader = await openTasks({file});
    for await (const {task} of watch(reader, dense, {initial: true})) {
      if (task.cwd === dense && ++seen === size) {
        break;
      }
    }
    return seen;
  }

  function cycle(cwd: string): string {
    const task = add(db, cwd, 'New task');
    return remove(db, cwd, task.id).id;
  }

  assert.equal(head, 3 * size);
  assert.equal(await watchInitial(), size);
  assert.equal(get(db, dense, '0').author, 'benchmark');
  assert.equal(changes(db, dense, {since: head}).length, 0);
  assert.equal(changes(db, dense, {since: head - 3}).length, 1);
  assert.equal(changes(db, undefined, {since: 0}).length, head);
  assert.notEqual(edit(), edit());
  assert.equal(roundTrip(), '0');
  assert.deepEqual(changes(db, undefined, {since: head}).map(e => e.action), [
    'ed',
    'ed',
    'rm',
    'ad',
    'rm',
    'ad',
  ]);
  assert.equal(cycle(dense), size.toString(36));
  assert.equal(cycle(gap), '1');
  reset.run(head);
  assert.equal(get(db, dense, lastId).description, `Task ${size - 1}`);
  assert.equal(count(db, dense), size);
  assert.equal(count(db, null), size);
  assert.equal(count(db, undefined), 3 * size);
  assert.equal(list(db, dense).length, size);
  assert.equal(list(db, null).length, size);
  assert.equal(list(db, undefined).length, 3 * size);

  const search = `"Task ${size - 1}"`;
  assert.equal(list(db, dense, {search}).length, 1);
  assert.equal(list(db, undefined, {search}).length, 3);

  const iterations = 20000 / size;

  // Mirror list() so both representations use fresh SQLite rows without
  // copying already-frozen tasks. Include parsing in every Instant read.
  interface TimedRow {
    id: number | string;
    created: string | Temporal.Instant;
  }

  function readTimes(eager: boolean): Readonly<TimedRow>[] {
    const rows = db.prepare(`
      SELECT tasks.* FROM tasks WHERE tasks.cwd IS ?
      ORDER BY tasks.created, tasks.rowid
    `).all(dense);
    return rows.map(raw => {
      const row = raw as unknown as TimedRow;
      row.id = row.id.toString(36);
      if (eager) {
        row.created = Temporal.Instant.from(row.created);
      }
      return Object.freeze(row);
    });
  }

  const zone = Temporal.Now.timeZoneId();
  function displayTimes(eager: boolean): string[] {
    return readTimes(eager).map(({created}) => {
      const time = typeof created === 'string' ? Temporal.Instant.from(created) : created;
      return time.toZonedDateTimeISO(zone)
        .toString({timeZoneName: 'never', fractionalSecondDigits: 0});
    });
  }

  assert.deepEqual(readTimes(false), list(db, dense));
  assert.deepEqual(displayTimes(false), displayTimes(true));
  for (const eager of [false, true]) {
    const label = eager ? 'Instant' : 'string';
    measure(`read ${label} / ${size}`, () => readTimes(eager), iterations);
    measure(`local ISO ${label} / ${size}`, () => displayTimes(eager), 3000 / size);
    measure(`API JSON ${label} / ${size}`, () => JSON.stringify(readTimes(eager)), iterations);
  }

  measure(`get by ID / ${size}`, () => get(db, dense, lastId), 2000);
  measure(`find directory / ${size}`, () => list(db, dense, {search}), 500);
  measure(`find all / ${3 * size}`, () => list(db, undefined, {search}), 500);
  measure(`count directory / ${size}`, () => count(db, dense), 1000);
  measure(`count global / ${size}`, () => count(db, null), 1000);
  measure(`count all / ${3 * size}`, () => count(db, undefined), 2000);
  measure(`list directory / ${size}`, () => list(db, dense), iterations);
  measure(`list global / ${size}`, () => list(db, null), iterations);
  measure(`list all / ${3 * size}`, () => list(db, undefined), iterations);
  measure(`snapshot directory / ${size}`, () => snapshot(db, dense), iterations);
  measure(`snapshot all / ${head}`, () => snapshot(db, undefined), iterations);
  measure(`revision / ${head}`, () => revision(db), 2000);
  measure(`idle poll / ${size}`, () => changes(db, dense, {since: head}), 1000);
  measure(`resume one / ${size}`, () => changes(db, dense, {since: head - 3}), 1000);
  measure(`replay directory / ${size}`, () => changes(db, dense, {since: 0}), iterations);
  measure(`replay all / ${head}`, () => changes(db, undefined, {since: 0}), iterations);
  bench(`watch initial / ${size}`, async b => {
    const runs = size === 10 ? 20 : 5;
    b.start();
    for (let i = 0; i < runs; i++) {
      await watchInitial();
    }
    b.end(runs);
  });
  mutation('guarded edit', edit, 250);
  mutation('move round trip', roundTrip, 100);
  mutation('add + delete dense', () => cycle(dense), iterations);
  mutation('add + delete gap', () => cycle(gap), 1000);
}
