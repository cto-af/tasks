import {type TaskList, Tasks} from '@cto.af/tasks';
import {after, bench} from 'node:bench';
import {batch, measure} from '@cto.af/bench';
import {mkdtemp, rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {backup} from 'node:sqlite';
import {openTasks} from '#database';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {write} from '#storage';

const dir = await mkdtemp(path.join(tmpdir(), 'tasks-bench-'));
after(() => rm(dir, {recursive: true, force: true}));

for (const size of [10, 1000]) {
  // Share an isolated memory database with a separate fixture connection.
  const options = {file: `file:tasks-${size}?mode=memory&cache=shared`, author: 'benchmark'};
  const db = await openTasks(options);
  assert.equal(db.location(), null);
  const tasks = await Tasks.open(options);
  after(() => tasks.close());
  const dense = tasks.current;
  const gap = await tasks.directory(dir);
  after(() => db.close());

  // Seed equal-sized lists without measuring setup or repeated ID scans.
  const seed = db.prepare(`INSERT INTO tasks (cwd, id, created, description, uuid, author)
    VALUES (?, ?, ?, ?, ?, task_actor())`);
  write(db, () => {
    for (let id = 0; id < size; id++) {
      const created = Temporal.Instant.fromEpochMilliseconds(id).toString({
        fractionalSecondDigits: 3,
      });
      for (const cwd of [dense.cwd, gap.cwd, null]) {
        seed.run(cwd, cwd === gap.cwd && id > 0 ? id + 1 : id, created, `Task ${id}`, randomUUID());
      }
    }
  });

  const head = tasks.revision();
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
    const task = dense.get('0');
    const text = task.description === 'Task 0' ? 'Edited' : 'Task 0';
    return dense.edit(task, text).version;
  }

  function roundTrip(): string {
    const moved = dense.move(dense.get('0'), gap);
    return gap.move(moved, dense).id;
  }

  // Stop after the initial snapshot, without waiting for a poll.
  async function watchInitial(): Promise<number> {
    let seen = 0;
    using reader = await Tasks.open({file});
    for await (const {task} of reader.current.watch({initial: true})) {
      if (task.cwd === dense.cwd && ++seen === size) {
        break;
      }
    }
    return seen;
  }

  function cycle(view: TaskList): string {
    const task = view.add('New task');
    return view.remove(task.id).id;
  }

  assert.equal(head, 3 * size);
  assert.equal(await watchInitial(), size);
  assert.equal(dense.get('0').author, 'benchmark');
  assert.equal(dense.changes({since: head}).length, 0);
  assert.equal(dense.changes({since: head - 3}).length, 1);
  assert.equal(tasks.all.changes({since: 0}).length, head);
  assert.notEqual(edit(), edit());
  assert.equal(roundTrip(), '0');
  assert.deepEqual(tasks.all.changes({since: head}).map(e => e.action), [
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
  assert.equal(dense.get(lastId).description, `Task ${size - 1}`);
  assert.equal(dense.count(), size);
  assert.equal(tasks.global.count(), size);
  assert.equal(tasks.all.count(), 3 * size);
  assert.equal(dense.list().length, size);
  assert.equal(tasks.global.list().length, size);
  assert.equal(tasks.all.list().length, 3 * size);

  const search = `"Task ${size - 1}"`;
  assert.equal(dense.find(search).length, 1);
  assert.equal(tasks.all.find(search).length, 3);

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
    `).all(dense.cwd);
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

  assert.deepEqual(readTimes(false), dense.list());
  assert.deepEqual(displayTimes(false), displayTimes(true));
  for (const eager of [false, true]) {
    const label = eager ? 'Instant' : 'string';
    measure(`read ${label} / ${size}`, () => readTimes(eager), iterations);
    measure(`local ISO ${label} / ${size}`, () => displayTimes(eager), 3000 / size);
    measure(`API JSON ${label} / ${size}`, () => JSON.stringify(readTimes(eager)), iterations);
  }

  measure(`get by ID / ${size}`, () => dense.get(lastId), 2000);
  measure(`find directory / ${size}`, () => dense.find(search), 500);
  measure(`find all / ${3 * size}`, () => tasks.all.find(search), 500);
  measure(`count directory / ${size}`, () => dense.count(), 1000);
  measure(`count global / ${size}`, () => tasks.global.count(), 1000);
  measure(`count all / ${3 * size}`, () => tasks.all.count(), 2000);
  measure(`list directory / ${size}`, () => dense.list(), iterations);
  measure(`list global / ${size}`, () => tasks.global.list(), iterations);
  measure(`list all / ${3 * size}`, () => tasks.all.list(), iterations);
  measure(`snapshot directory / ${size}`, () => dense.snapshot(), iterations);
  measure(`snapshot all / ${head}`, () => tasks.all.snapshot(), iterations);
  measure(`revision / ${head}`, () => tasks.revision(), 2000);
  measure(`idle poll / ${size}`, () => dense.changes({since: head}), 1000);
  measure(`resume one / ${size}`, () => dense.changes({since: head - 3}), 1000);
  measure(`replay directory / ${size}`, () => dense.changes({since: 0}), iterations);
  measure(`replay all / ${head}`, () => tasks.all.changes({since: 0}), iterations);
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
