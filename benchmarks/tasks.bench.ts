import {type TaskList, Tasks} from '@cto.af/tasks';
import {after, bench} from 'node:bench';
import {batch, measure} from '@cto.af/bench';
import {mkdtemp, rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';

const dir = await mkdtemp(path.join(tmpdir(), 'tasks-bench-'));
after(() => rm(dir, {recursive: true, force: true}));

for (const size of [10, 1000]) {
  const options = {file: ':memory:', author: 'benchmark'};
  const texts = Array.from({length: size}, (_, i) => `Task ${i}`);
  const file = path.join(dir, `${size}.db`);
  const tasks = await Tasks.open(options);
  after(() => tasks.close());
  const dense = tasks.current;
  const lastId = (size - 1).toString(36);

  async function seed(owner: Tasks): Promise<void> {
    const other = await owner.directory(dir);
    other.addMany(texts);
    owner.global.addMany(texts);
    owner.current.addMany(texts);
  }

  await seed(tasks);
  const head = tasks.revision();
  {
    using disk = await Tasks.open({...options, file});
    await seed(disk);
  }

  // Prune write samples without changing the history used for reads.
  const writer = await Tasks.open(options);
  after(() => writer.close());
  const full = writer.current;
  const gap = await writer.directory(dir);
  full.addMany(texts);
  gap.addMany(['Task 0', 'placeholder', ...texts.slice(1)]);
  gap.remove('1');
  writer.global.addMany(texts);
  const start = writer.revision();

  function mutation(name: string, fn: () => unknown, runs: number): void {
    const sample = batch(fn, runs);
    bench(`${name} / ${size}`, b => {
      sample(b);
      writer.prune({days: 0});
    });
  }

  function edit(): string {
    const task = full.get('0');
    const text = task.description === 'Task 0' ? 'Edited' : 'Task 0';
    return full.edit(task, text).version;
  }

  function roundTrip(): string {
    const moved = full.move(full.get('0'), gap);
    return gap.move(moved, full).id;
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
  assert.deepEqual(dense.changes({since: head}), {changes: [], revision: head});
  assert.equal(dense.changes({since: head - 1}).changes.length, 1);
  assert.equal(tasks.all.changes({since: 0}).changes.length, head);
  assert.notEqual(edit(), edit());
  assert.equal(roundTrip(), '0');
  const {changes} = writer.all.changes({since: start});
  assert.deepEqual(changes.map(e => e.action), [
    'ed',
    'ed',
    'rm',
    'ad',
    'rm',
    'ad',
  ]);
  assert.equal(cycle(full), size.toString(36));
  assert.equal(cycle(gap), '1');
  writer.prune({days: 0});
  assert.equal(dense.get(lastId).description, `Task ${size - 1}`);
  assert.equal(dense.count(), size);
  assert.equal(tasks.global.count(), size);
  assert.equal(tasks.all.count(), 3 * size);
  assert.equal(dense.list().length, size);
  assert.equal(tasks.global.list().length, size);
  assert.equal(tasks.all.list().length, 3 * size);

  const search = `"Task ${size - 1}"`;
  assert.equal(dense.count({search}), 1);
  assert.equal(tasks.all.count({search}), 3);
  assert.equal(dense.find(search).length, 1);
  assert.equal(tasks.all.find(search).length, 3);

  const iterations = 20000 / size;

  // Project both representations from the same immutable list results.
  function readTimes(eager: boolean): {created: string | Temporal.Instant}[] {
    return dense.list().map(task => Object.freeze({
      ...task,
      created: eager ? Temporal.Instant.from(task.created) : task.created,
    }));
  }

  const zone = Temporal.Now.timeZoneId();
  function displayTimes(eager: boolean): string[] {
    return readTimes(eager).map(({created}) => {
      const time = typeof created === 'string' ? Temporal.Instant.from(created) : created;
      return time.toZonedDateTimeISO(zone)
        .toString({timeZoneName: 'never', fractionalSecondDigits: 0});
    });
  }

  assert.deepEqual(readTimes(false), dense.list().map(task => ({...task})));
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
  measure(`count FTS directory / ${size}`, () => dense.count({search}), 500);
  measure(`count FTS all / ${3 * size}`, () => tasks.all.count({search}), 500);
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
  measure(`resume one / ${size}`, () => dense.changes({since: head - 1}), 1000);
  measure(`replay directory / ${size}`, () => dense.changes({since: 0}), iterations);
  measure(`replay all / ${head}`, () => tasks.all.changes({since: 0}), iterations);
  bench(`reopen database / ${3 * size}`, async b => {
    const runs = 20;
    b.start();
    for (let i = 0; i < runs; i++) {
      using _reader = await Tasks.open({file});
    }
    b.end(runs);
  });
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
  mutation('add + delete dense', () => cycle(full), iterations);
  mutation('add + delete gap', () => cycle(gap), 1000);
}
