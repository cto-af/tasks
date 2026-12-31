import {type DB, assertOpen, checkOptions, revision, taskFromRow} from './storage.js';
import {ExpiredRevisionError} from './errors.js';
import type {Task} from './task.js';
import timers from 'node:timers/promises';

export interface ListOptions {
  /** SQLite FTS5 expression matching descriptions. */
  search?: string;
}

export interface ChangesOptions {
  /** Exclusive revision cursor. Omit to read all retained history. */
  since?: number;
}

/** Start with current tasks, replay after a cursor, or follow new changes. */
export type WatchOptions = {
  /** Polling interval in milliseconds (1–2147483647). Defaults to 500. */
  poll?: number;

  /** Abort to stop watching. */
  signal?: AbortSignal;

  /** Called once after capturing the cursor, before yielding changes. */
  onReady?(): void;
} & ({
  /** Emit current tasks as additions before following changes. */
  initial: true;
  since?: never;
} | {
  initial?: false;

  /** Replay changes after this exclusive revision before following new ones. */
  since?: number;
});

/** A single recorded change and its task snapshot. */
export interface TaskChange {
  /** Identity responsible for this change, or null when unknown. */
  readonly actor: string | null;
  readonly revision: number;

  /** Change time as an ISO 8601 UTC string with millisecond precision. */
  readonly changed: string;
  readonly action: 'ad' | 'rm' | 'ed';
  readonly task: Task;
}

/** A scoped batch and the database-wide cursor read in the same transaction. */
export interface TaskChanges {
  /** Matching changes in revision order. */
  readonly changes: TaskChange[];

  /** Resume from this revision even when the batch is empty. */
  readonly revision: number;
}

/** A scoped task list and the database-wide cursor for resuming from it. */
export interface TaskSnapshot {
  readonly tasks: Task[];
  readonly revision: number;
}

/** Read-only operations shared by individual lists and the combined view. */
export interface TaskQuery {
  /** Count matching tasks in this scope. */
  count(options?: ListOptions): number;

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

function checkRevision(since?: number): void {
  if (since !== undefined) {
    if (typeof since !== 'number') {
      throw new TypeError('Expected a numeric revision');
    }
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new RangeError('Invalid revision');
    }
  }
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

type Scope = string | null | undefined;

/** Internal connection shared by the views of a single Tasks instance. */
export class Connection {
  public readonly closed: AbortSignal;
  readonly #db: DB;

  public constructor(db: DB, closed: AbortSignal) {
    this.#db = db;
    this.closed = closed;
  }

  public get db(): DB {
    return this.#db;
  }
}

// The connection is never a reflected property of a public view.
const connections = new WeakMap<Query<Scope>, Connection>();

/**
 * Look up a view's connection inside the package.
 *
 * @param view A query or list.
 * @returns The connection used by the view.
 * @throws If the receiver is not a registered view.
 */
export function connectionFor(view: Query<Scope>): Connection {
  const connection = connections.get(view);
  if (!connection) {
    throw new TypeError('Invalid query receiver');
  }
  return connection;
}

/** Shared read operations for one list or all lists. */
export class Query<S extends Scope> implements TaskQuery {
  readonly #cwd: S;

  /**
   * Bind a view to the connection owned by Tasks.
   *
   * @param connection Internal connection shared by the views.
   * @param cwd Directory, null for global, or undefined for all lists.
   * @throws If constructed without an internal connection.
   * @hidden
   */
  public constructor(connection: Connection, cwd: S) {
    if (!(connection instanceof Connection)) {
      throw new TypeError('Use Tasks.open() to obtain a task list');
    }
    connections.set(this, connection);
    this.#cwd = cwd;
    Object.freeze(this);
  }

  /** Stored scope of the view. */
  public get cwd(): S {
    return this.#cwd;
  }

  /**
   * Count matching tasks without loading or sorting them.
   *
   * @param options Optional full-text filter.
   * @returns The number of matching tasks.
   */
  public count(options: ListOptions = {}): number {
    if (arguments.length > 0) {
      checkOptions(options, ['search'], arguments.length > 1);
    }
    const {db} = connectionFor(this);
    assertOpen(db);
    const {from, params} = this.#source(options.search);
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${from}`).get(...params);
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
    return withRevision(connectionFor(this).db, head => ({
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
    const {since} = options;
    checkRevision(since);
    return this.#readBatch(since);
  }

  /**
   * Follow changes until stopped or the connection closes.
   *
   * @param options Replay, polling and cancellation settings.
   * @returns A stream of changes for this list.
   * @throws If the watch options are invalid.
   */
  public watch(options: WatchOptions = {}): AsyncGenerator<TaskChange> {
    checkOptions(
      options,
      ['initial', 'since', 'poll', 'signal', 'onReady'],
      arguments.length > 1
    );
    const {db, closed} = connectionFor(this);
    assertOpen(db);
    const {initial = false, since, poll = 500, signal, onReady} = options;
    if (typeof initial !== 'boolean') {
      throw new TypeError('Expected a boolean initial option');
    }
    if (initial && since !== undefined) {
      throw new TypeError('Cannot combine initial and since');
    }
    checkRevision(since);
    if (typeof poll !== 'number') {
      throw new TypeError('Expected a numeric poll interval');
    }
    if (!Number.isInteger(poll) || poll < 1 || poll > 2147483647) {
      throw new RangeError('Expected poll to be 1 to 2147483647 milliseconds');
    }
    if (onReady !== undefined && typeof onReady !== 'function') {
      throw new TypeError('Expected onReady to be a function');
    }
    const stop = signal === undefined ?
      closed :
      AbortSignal.any([closed, signal]);
    return this.#watch({initial, since, poll, signal: stop, onReady});
  }

  #source(search?: string): {from: string; params: (string | null)[]} {
    const cwd = this.#cwd;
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
    return {from, params};
  }

  #list(search?: string): Task[] {
    const {db} = connectionFor(this);
    assertOpen(db);
    const {from, params} = this.#source(search);
    const query = db.prepare(`
      SELECT tasks.* FROM ${from} ORDER BY tasks.created, tasks.rowid
    `);
    return query.all(...params).map(taskFromRow);
  }

  async *#watch(options: {
    initial: boolean;
    since: number | undefined;
    poll: number;
    signal: AbortSignal;
    onReady: WatchOptions['onReady'];
  }): AsyncGenerator<TaskChange> {
    const {initial, since, poll, signal, onReady} = options;
    if (signal.aborted) {
      return;
    }
    let batch = initial || since !== undefined ?
      this.#readBatch(since, initial) :
      {revision: revision(connectionFor(this).db), changes: []};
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
        await timers.setTimeout(poll, undefined, {signal});
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        throw error;
      }
      // Materialize each batch before yielding so slow readers hold no lock.
      batch = this.#readBatch(cursor);
    }
  }

  #readBatch(
    since: number | undefined,
    initial = false
  ): TaskChanges {
    const {db} = connectionFor(this);
    const cwd = this.#cwd;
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
