import {after, bench} from 'node:bench';
import {batch, measure} from '@cto.af/bench';
import {changes, count, get, insert, list, move, openTasks, revision, watch, write} from '@cto.af/tasks';
import {mkdtemp, rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {backup} from 'node:sqlite';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';

const dir = await mkdtemp(path.join(tmpdir(), 'tasks-bench-'));
after(() => rm(dir, {recursive: true, force: true}));

const dense = path.resolve('dense');
const gap = path.resolve('gap');

for (const size of [10, 1000]) {
  const db = await openTasks(':memory:', 'benchmark');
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
    return write(db, () => {
      const task = get(db, dense, 0);
      const text = task.description === 'Task 0' ? 'Edited' : 'Task 0';
      db.prepare('UPDATE tasks SET description = ? WHERE uuid = ? AND version = ?')
        .run(text, task.uuid, task.version);
      return get(db, dense, 0).version;
    });
  }

  function roundTrip(): number {
    return write(db, () => {
      const id = move(db, get(db, dense, 0), gap);
      return move(db, get(db, gap, id), dense);
    });
  }

  // Stop after the initial snapshot, without waiting for a poll.
  async function snapshot(): Promise<number> {
    let seen = 0;
    for await (const {task} of watch(dense, {file, initial: true})) {
      if (task.cwd === dense && ++seen === size) {
        break;
      }
    }
    return seen;
  }

  const remove = db.prepare('DELETE FROM tasks WHERE cwd = ? AND id = ?');
  function cycle(cwd: string): number {
    return write(db, () => {
      const id = insert(db, cwd, 'New task');
      remove.run(cwd, id);
      return id;
    });
  }

  assert.equal(head, 3 * size);
  assert.equal(await snapshot(), size);
  assert.equal(get(db, dense, 0).author, 'benchmark');
  assert.equal(changes(db, dense, head).length, 0);
  assert.equal(changes(db, dense, head - 3).length, 1);
  assert.equal(changes(db, undefined, 0).length, head);
  assert.notEqual(edit(), edit());
  assert.equal(roundTrip(), 0);
  assert.deepEqual(changes(db, undefined, head).map(e => e.action), [
    'ed',
    'ed',
    'rm',
    'ad',
    'rm',
    'ad',
  ]);
  assert.equal(cycle(dense), size);
  assert.equal(cycle(gap), 1);
  reset.run(head);
  assert.equal(get(db, dense, size - 1).description, `Task ${size - 1}`);
  assert.equal(count(db, dense), size);
  assert.equal(count(db, null), size);
  assert.equal(count(db, undefined), 3 * size);
  assert.equal(list(db, dense).length, size);
  assert.equal(list(db, null).length, size);
  assert.equal(list(db, undefined).length, 3 * size);

  const search = `"Task ${size - 1}"`;
  assert.equal(list(db, dense, search).length, 1);
  assert.equal(list(db, undefined, search).length, 3);

  const iterations = 20000 / size;
  measure(`get by ID / ${size}`, () => get(db, dense, size - 1), 2000);
  measure(`find directory / ${size}`, () => list(db, dense, search), 500);
  measure(`find all / ${3 * size}`, () => list(db, undefined, search), 500);
  measure(`count directory / ${size}`, () => count(db, dense), 1000);
  measure(`count global / ${size}`, () => count(db, null), 1000);
  measure(`count all / ${3 * size}`, () => count(db, undefined), 2000);
  measure(`list directory / ${size}`, () => list(db, dense), iterations);
  measure(`list global / ${size}`, () => list(db, null), iterations);
  measure(`list all / ${3 * size}`, () => list(db, undefined), iterations);
  measure(`revision / ${head}`, () => revision(db), 2000);
  measure(`idle poll / ${size}`, () => changes(db, dense, head), 1000);
  measure(`resume one / ${size}`, () => changes(db, dense, head - 3), 1000);
  measure(`replay directory / ${size}`, () => changes(db, dense, 0), iterations);
  measure(`replay all / ${head}`, () => changes(db, undefined, 0), iterations);
  bench(`watch initial / ${size}`, async b => {
    const runs = size === 10 ? 20 : 5;
    b.start();
    for (let i = 0; i < runs; i++) {
      await snapshot();
    }
    b.end(runs);
  });
  mutation('guarded edit', edit, 250);
  mutation('move round trip', roundTrip, 100);
  mutation('add + delete dense', () => cycle(dense), iterations);
  mutation('add + delete gap', () => cycle(gap), 1000);
}
