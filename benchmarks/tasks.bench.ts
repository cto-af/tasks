import {count, get, insert, list, openTasks, write} from '@cto.af/tasks';
import {after} from 'node:bench';
import assert from 'node:assert/strict';
import {measure} from '@cto.af/bench';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const dense = path.resolve('dense');
const gap = path.resolve('gap');

for (const size of [10, 1000]) {
  const db = await openTasks(':memory:');
  after(() => db.close());

  // Seed equal-sized lists without measuring setup or repeated ID scans.
  const seed = db.prepare('INSERT INTO tasks (cwd, id, created, description, uuid) VALUES (?, ?, ?, ?, ?)');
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

  // Delete the new row in the same transaction to keep each sample identical.
  const remove = db.prepare('DELETE FROM tasks WHERE cwd = ? AND id = ?');
  function cycle(cwd: string): number {
    return write(db, () => {
      const id = insert(db, cwd, 'New task');
      remove.run(cwd, id);
      return id;
    });
  }

  assert.equal(cycle(dense), size);
  assert.equal(cycle(gap), 1);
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
  measure(`add + delete dense / ${size}`, () => cycle(dense), iterations);
  measure(`add + delete gap / ${size}`, () => cycle(gap), 1000);
}
