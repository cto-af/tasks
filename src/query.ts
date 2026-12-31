import type {ChangesOptions, ListOptions, Task, TaskChange, TaskChanges, TaskSnapshot, WatchOptions} from './index.js';
import {type DB, assertOpen, checkOptions, revision, taskFromRow} from './storage.js';
import {ExpiredRevisionError} from './errors.js';
import {setTimeout as delay} from 'node:timers/promises';

/** Read-only operations shared by individual lists and the combined view. */
export interface TaskQuery {
  /** Count matching tasks in this scope. */
  count(): number;

  /** List tasks oldest first, optionally filtering by FTS5 expression. */
  list(options?: ListOptions): Task[];

  /** Read the list and a matching database-wide revision atomically. */
  snapshot(options?: ListOptions): TaskSnapshot;

  /** Search descriptions using a SQLite FTS5 expression. */
  find(query: string): Task[];

  /** Read retained changes and a matching database-wide revision. */
  changes(options?: ChangesOptions): TaskChanges;

  /** Replay or snapshot tasks and follow changes until stopped. */
  watch(options?: WatchOptions): AsyncGenerator<TaskChange>;
}

// Pin the database snapshot with the revision read. A savepoint also works
// inside a caller's existing transaction without committing it.
function withRevision<T>(db: DB, read: (head: number) => T): T {
  assertOpen(db);
  db.exec('SAVEPOINT task_read');
  try {
    return read(revision(db));
  } finally {
    db.exec('RELEASE task_read');
  }
}

/** Shared read operations for one list or all lists. */
export class Query implements TaskQuery {
  readonly #db: DB;
  readonly #cwd: string | null | undefined;
  readonly #closed: AbortSignal;

  public constructor(
    db: DB,
    cwd: string | null | undefined,
    closed: AbortSignal
  ) {
    this.#db = db;
    this.#cwd = cwd;
    this.#closed = closed;
    Object.freeze(this);
  }

  /**
   * Count tasks in this list.
   *
   * @returns The number of tasks.
   */
  public count(): number {
    const db = this.#db;
    const cwd = this.#cwd;
    assertOpen(db);
    const sql = 'SELECT COUNT(*) AS total FROM tasks';
    const row = cwd === undefined ?
      db.prepare(sql).get() :
      db.prepare(`${sql} WHERE cwd IS ?`).get(cwd);
    return row?.total as number;
  }

  /**
   * List tasks oldest first.
   *
   * @param options Optional full-text filter.
   * @returns Matching tasks.
   */
  public list(options: ListOptions = {}): Task[] {
    checkOptions(options, ['search'], arguments.length > 1);
    return this.#list(options.search);
  }

  /**
   * Read the list and its database-wide revision atomically.
   *
   * @param options Optional full-text filter.
   * @returns Matching tasks and a cursor for subsequent changes.
   */
  public snapshot(options: ListOptions = {}): TaskSnapshot {
    checkOptions(options, ['search'], arguments.length > 1);
    return withRevision(this.#db, head => ({
      tasks: this.#list(options.search),
      revision: head,
    }));
  }

  /**
   * Search task descriptions.
   *
   * @param query SQLite FTS5 expression.
   * @returns Matching tasks in creation order.
   */
  public find(query: string): Task[] {
    return this.list({search: query});
  }

  /**
   * Read retained history.
   *
   * @param options Optional exclusive revision cursor.
   * @returns Matching changes and a cursor for the next read.
   */
  public changes(options: ChangesOptions = {}): TaskChanges {
    checkOptions(options, ['since'], arguments.length > 1);
    return this.#readBatch(options);
  }

  /**
   * Follow changes until stopped or the connection closes.
   *
   * @param options Replay, polling and cancellation settings.
   * @returns A stream of changes for this list.
   */
  public watch(options: WatchOptions = {}): AsyncGenerator<TaskChange> {
    checkOptions(
      options,
      ['initial', 'since', 'poll', 'signal', 'onReady'],
      arguments.length > 1
    );
    assertOpen(this.#db);
    const signal = options.signal ?
      AbortSignal.any([this.#closed, options.signal]) :
      this.#closed;
    return this.#watch(options, signal);
  }

  #list(search?: string): Task[] {
    const db = this.#db;
    const cwd = this.#cwd;
    assertOpen(db);
    const params: (string | null)[] = [];
    let from = 'tasks';
    if (search !== undefined) {
      from += ' JOIN task_search(?) AS matches ON matches.rowid = tasks.rowid';
      params.push(search);
    }
    if (cwd !== undefined) {
      from += ' WHERE tasks.cwd IS ?';
      params.push(cwd);
    }
    const query = db.prepare(`
      SELECT tasks.* FROM ${from} ORDER BY tasks.created, tasks.rowid
    `);
    return query.all(...params).map(taskFromRow);
  }

  async *#watch(
    options: WatchOptions,
    signal: AbortSignal
  ): AsyncGenerator<TaskChange> {
    if (signal.aborted) {
      return;
    }
    const {initial, since, poll = 500, onReady} = options;
    if (initial && since !== undefined) {
      throw new TypeError('Cannot combine initial and since');
    }
    let batch = initial || since !== undefined ?
      this.#readBatch(options, initial) :
      {revision: revision(this.#db), changes: []};
    let cursor = since ?? batch.revision;
    onReady?.();
    while (!signal.aborted) {
      // Advance even when all the changes belong to other directories.
      cursor = Math.max(cursor, batch.revision);
      for (const change of batch.changes) {
        if (signal.aborted) {
          return;
        }
        yield change;
      }
      try {
        await delay(poll, undefined, {signal});
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        throw error;
      }
      // Materialize each batch before yielding so slow readers hold no lock.
      batch = this.#readBatch({since: cursor});
    }
  }

  #readBatch(
    {since}: ChangesOptions,
    initial = false
  ): TaskChanges {
    const db = this.#db;
    const cwd = this.#cwd;
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
      throw new RangeError('Invalid revision');
    }
    return withRevision(db, head => {
      if (since !== undefined) {
        const minimum = db.prepare(
          'SELECT coalesce(min(revision) - 1, ?) AS minimum FROM task_changes'
        ).get(head)?.minimum as number;
        if (since < minimum) {
          throw new ExpiredRevisionError(since, minimum);
        }
      }
      const source = initial ?
        `
        SELECT revision, changed, actor, 'ad' AS action, tasks.*
        FROM tasks JOIN (
          SELECT * FROM task_baseline
          UNION ALL
          SELECT uuid, version, revision, changed, actor FROM task_changes WHERE action != 'rm'
        ) USING (uuid, version)
      ` :
        'SELECT * FROM task_changes';
      const query = db.prepare(`
        ${source} WHERE revision > ? ${cwd === undefined ? '' : 'AND cwd IS ?'}
        ORDER BY revision
      `);
      const cursor = since ?? 0;
      const rows = query.all(...(cwd === undefined ? [cursor] : [cursor, cwd]));
      const changes = rows.map(({
        revision: rev,
        changed,
        action,
        actor,
        ...task
      }) => ({
        revision: rev,
        changed,
        actor,
        action,
        task: taskFromRow(task),
      })) as unknown as TaskChange[];
      return {changes, revision: head};
    });
  }
}
