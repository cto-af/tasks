import * as sqlite from 'node:sqlite';
import type {ChangesOptions, ListOptions, PruneOptions, Task, TaskChange, TaskQuery, TaskRef, TaskSnapshot, TasksOptions, VersionOptions, WatchOptions} from './index.js';
import {
  ExpiredRevisionError,
  TaskNotFoundError,
  UnsupportedSchemaError,
  VersionConflictError,
} from './errors.js';
import {clean, insert, nextId, write} from './storage.js';
import {setTimeout as delay} from 'node:timers/promises';
import envPaths from 'env-paths';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';

// Earlier Node 26 releases and their typings use the original name.
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for early Node 26
const {Database = sqlite.DatabaseSync} = sqlite as typeof sqlite & {
  Database?: typeof sqlite.DatabaseSync;
};

const SCHEMA_VERSION = 4;
const {data: ctoafData} = envPaths('@cto.af');

/**
 * Resolve the configured database location without opening it.
 *
 * @returns The absolute filename or SQLite's in-memory marker.
 */
export function databasePath(): string {
  const file = process.env.T_DATABASE || path.join(ctoafData, 'tasks', 'tasks.db');
  return file === ':memory:' ? file : path.resolve(file);
}

export type DB = sqlite.DatabaseSync;

function initialize(db: DB): void {
  db.exec(`
    CREATE TABLE tasks (
      id INTEGER NOT NULL CHECK(id >= 0),
      cwd TEXT,
      created TEXT NOT NULL,
      description TEXT NOT NULL,
      uuid TEXT NOT NULL UNIQUE,
      version TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
      author TEXT,
      UNIQUE(cwd, id)
    ) STRICT;
    CREATE TRIGGER tasks_identity BEFORE UPDATE OF uuid ON tasks
    WHEN new.uuid IS NOT old.uuid BEGIN
      SELECT RAISE(ABORT, 'Task UUID is immutable');
    END;
    CREATE TRIGGER tasks_author BEFORE UPDATE OF author ON tasks
    WHEN new.author IS NOT old.author BEGIN
      SELECT RAISE(ABORT, 'Task author is immutable');
    END;
    CREATE TABLE task_changes (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      changed TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      action TEXT NOT NULL CHECK(action IN ('ad', 'ed', 'rm')),
      id INTEGER NOT NULL,
      cwd TEXT,
      created TEXT NOT NULL,
      description TEXT NOT NULL,
      uuid TEXT NOT NULL,
      version TEXT NOT NULL,
      author TEXT,
      actor TEXT
    ) STRICT;
    CREATE TABLE task_baseline (
      uuid TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      revision INTEGER NOT NULL,
      changed TEXT NOT NULL,
      actor TEXT
    ) STRICT;
    CREATE INDEX changes_by_scope ON task_changes(cwd, revision);

    CREATE TRIGGER log_insert AFTER INSERT ON tasks BEGIN
      INSERT INTO task_changes(action, id, cwd, created, description, uuid, version, author, actor)
        VALUES ('ad', new.id, new.cwd, new.created, new.description, new.uuid, new.version,
                new.author, task_actor());
    END;
    CREATE TRIGGER log_delete AFTER DELETE ON tasks BEGIN
      INSERT INTO task_changes(action, id, cwd, created, description, uuid, version, author, actor)
        VALUES ('rm', old.id, old.cwd, old.created, old.description, old.uuid, old.version,
                old.author, task_actor());
    END;
    CREATE TRIGGER tasks_version AFTER UPDATE OF description, cwd, id ON tasks
    WHEN new.description IS NOT old.description OR new.cwd IS NOT old.cwd
      OR new.id IS NOT old.id BEGIN
      -- Record the old location before publishing the new one.
      INSERT INTO task_changes(action, id, cwd, created, description, uuid, version, author, actor)
        SELECT 'rm', old.id, old.cwd, old.created, old.description, old.uuid, old.version,
               old.author, task_actor()
        WHERE new.cwd IS NOT old.cwd OR new.id IS NOT old.id;

      UPDATE tasks SET version = lower(hex(randomblob(16))) WHERE rowid = new.rowid;
      -- Read the refreshed version from tasks, since new.version is still the old token.
      INSERT INTO task_changes(action, id, cwd, created, description, uuid, version, author, actor)
        SELECT CASE WHEN new.cwd IS NOT old.cwd OR new.id IS NOT old.id
                    THEN 'ad' ELSE 'ed' END,
               id, cwd, created, description, uuid, version, author, task_actor()
        FROM tasks WHERE rowid = new.rowid;
    END;
    CREATE UNIQUE INDEX global_id ON tasks(id) WHERE cwd IS NULL;

    CREATE VIRTUAL TABLE task_search USING fts5(
      description, content='tasks', content_rowid='rowid'
    );
    CREATE TRIGGER tasks_insert AFTER INSERT ON tasks BEGIN
      INSERT INTO task_search(rowid, description)
        VALUES (new.rowid, new.description);
    END;
    CREATE TRIGGER tasks_delete AFTER DELETE ON tasks BEGIN
      INSERT INTO task_search(task_search, rowid, description)
        VALUES ('delete', old.rowid, old.description);
    END;
    CREATE TRIGGER tasks_update AFTER UPDATE OF description ON tasks BEGIN
      INSERT INTO task_search(task_search, rowid, description)
        VALUES ('delete', old.rowid, old.description);
      INSERT INTO task_search(rowid, description)
        VALUES (new.rowid, new.description);
    END;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

/**
 * Reject positional arguments before silently ignoring a guard or dry run.
 *
 * @param options Named options supplied by the caller.
 * @param extra Whether unexpected arguments were supplied.
 * @throws If options are invalid.
 */
export function checkOptions(options: object, extra = false): void {
  if (extra || !options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Expected a named options object');
  }
}

/**
 * Open or initialize the task database.
 *
 * @param options Database path and writer identity.
 * @returns An open SQLite connection.
 * @throws If the schema version is unsupported.
 */
export async function openTasks(
  options: TasksOptions = {}
): Promise<sqlite.DatabaseSync> {
  checkOptions(options, arguments.length > 1);
  const {
    file = databasePath(),
    author = process.env.T_AUTHOR || process.env.USER,
  } = options;
  await mkdir(path.dirname(file), {recursive: true});
  const db = new Database(file, {timeout: 5000});
  try {
    const actor = author?.trim() || null;
    db.function('task_actor', () => actor);
    const version = db.prepare('PRAGMA user_version');
    if (version.get()?.user_version !== SCHEMA_VERSION) {
      write(db, () => {
        // Another process may have upgraded while we waited for the lock.
        const current = version.get()?.user_version as number;
        if (current === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get()) {
          initialize(db);
        } else if (current !== SCHEMA_VERSION) {
          throw new UnsupportedSchemaError(current, SCHEMA_VERSION);
        }
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function parseId(value: string): number {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9]+$/u.test(value)) {
    throw new TypeError(`Invalid task ID: ${value}`);
  }
  const id = Number.parseInt(value, 36);
  if (!Number.isSafeInteger(id)) {
    throw new RangeError(`Invalid task ID: ${value}`);
  }
  return id;
}

// SQLite owns the numeric representation. Normalize each fresh row before
// freezing it so every public path exposes the same lowercase ID.
function taskFromRow(row: {[key: string]: sqlite.SQLOutputValue}): Task {
  row.id = (row.id as number).toString(36);
  return Object.freeze(row) as unknown as Task;
}

/**
 * Read the latest change number across all scopes.
 *
 * @param db Open task database.
 * @returns The last revision, or zero for an empty history.
 */
export function revision(db: DB): number {
  // AUTOINCREMENT keeps the high-water mark even after a full prune.
  return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'task_changes'")
    .get()?.seq as number ?? 0;
}

/**
 * Prune the oldest contiguous history across every scope.
 *
 * @param db Open task database.
 * @param options Retention period and preview mode.
 * @returns Number of changes removed or eligible.
 * @throws If the retention period is invalid.
 */
export function prune(db: DB, options: PruneOptions = {}): number {
  checkOptions(options);
  const {days = 30, dryRun = false} = options;
  if (!Number.isSafeInteger(days) || days < 0 || days > 365000) {
    throw new RangeError('Expected 0 to 365000 retention days');
  }
  const cutoff = Temporal.Now.instant().subtract({hours: days * 24})
    .toString({fractionalSecondDigits: 3});
  return write(db, () => {
    // Stop at the first retained event even if the system clock moved back.
    const head = revision(db);
    const through = days === 0 ?
      head :
      db.prepare(
        'SELECT coalesce(min(revision) - 1, ?) AS last FROM task_changes WHERE changed >= ?'
      ).get(head, cutoff)?.last as number;
    if (dryRun) {
      return db.prepare('SELECT count(*) AS n FROM task_changes WHERE revision <= ?')
        .get(through)?.n as number;
    }
    // Preserve only the metadata needed to reconstruct live snapshots.
    db.prepare(`
      DELETE FROM task_baseline WHERE NOT EXISTS (
        SELECT 1 FROM tasks WHERE tasks.uuid = task_baseline.uuid
          AND tasks.version = task_baseline.version
      )
    `).run();
    db.prepare(`
      INSERT INTO task_baseline
      SELECT uuid, version, revision, changed, actor
      FROM task_changes JOIN tasks USING (uuid, version)
      WHERE revision <= ? AND action != 'rm'
    `).run(through);
    return Number(db.prepare('DELETE FROM task_changes WHERE revision <= ?')
      .run(through).changes);
  });
}

// Pin the database snapshot with the revision read. A savepoint also works
// inside a caller's existing transaction without committing it.
function withRevision<T>(db: DB, read: (head: number) => T): T {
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
    const db = this.#db;
    const cwd = this.#cwd;
    checkOptions(options);
    const {search} = options;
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

  /**
   * Read the list and its database-wide revision atomically.
   *
   * @param options Optional full-text filter.
   * @returns Matching tasks and a cursor for subsequent changes.
   */
  public snapshot(options?: ListOptions): TaskSnapshot {
    return withRevision(this.#db, head => ({
      tasks: this.list(options),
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
   * @returns Changes in revision order.
   */
  public changes(options: ChangesOptions = {}): TaskChange[] {
    checkOptions(options);
    return this.#readBatch(options).events;
  }

  /**
   * Follow changes until stopped or the connection closes.
   *
   * @param options Replay, polling and cancellation settings.
   * @returns A stream of changes for this list.
   */
  public watch(options: WatchOptions = {}): AsyncGenerator<TaskChange> {
    checkOptions(options);
    const signal = options.signal ?
      AbortSignal.any([this.#closed, options.signal]) :
      this.#closed;
    return this.#watch(options, signal);
  }

  async *#watch(
    options: WatchOptions,
    signal: AbortSignal
  ): AsyncGenerator<TaskChange> {
    const {initial, since, poll = 500, onReady} = options;
    if (initial && since !== undefined) {
      throw new Error('Cannot combine initial and since');
    }
    let batch = initial || since !== undefined ?
      this.#readBatch(options, initial) :
      {head: revision(this.#db), events: []};
    let cursor = since ?? batch.head;
    onReady?.();
    while (!signal.aborted) {
      // Advance even when all the changes belong to other directories.
      cursor = Math.max(cursor, batch.head);
      for (const change of batch.events) {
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
  ): {head: number; events: TaskChange[]} {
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
      const events = rows.map(({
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
      return {head, events};
    });
  }
}

// Internal factory for Tasks and SQLite fixtures. Keep the constructor private.
export let createList: (
  db: DB,
  cwd: string | null,
  closed: AbortSignal
) => TaskList;

/** One directory or the global list, bound to a Tasks connection. */
export class TaskList extends Query {
  readonly #db: DB;
  readonly #cwd: string | null;

  static {
    createList = (db, cwd, closed): TaskList => new TaskList(db, cwd, closed);
  }

  private constructor(db: DB, cwd: string | null, closed: AbortSignal) {
    super(db, cwd, closed);
    this.#db = db;
    this.#cwd = cwd;
  }

  /** The directory for this list, or null for global tasks. */
  public get cwd(): string | null {
    return this.#cwd;
  }

  /**
   * Read one task.
   *
   * @param id Base36 task ID.
   * @param options Optional version guard.
   * @returns The current task snapshot.
   */
  public get(id: string, options?: VersionOptions): Task {
    return this.#getByNumber(parseId(id), options);
  }

  /**
   * Create a task using the lowest available ID.
   *
   * @param description Task text.
   * @returns The new task.
   */
  public add(description: string): Task {
    const text = clean(description);
    return write(this.#db, () => this.#insert(text));
  }

  /**
   * Create tasks atomically.
   *
   * @param descriptions Task texts.
   * @returns New tasks in input order.
   */
  public addMany(descriptions: readonly string[]): Task[] {
    const texts = descriptions.map(clean);
    return write(this.#db, () => texts.map(text => this.#insert(text)));
  }

  /**
   * Replace a task description.
   *
   * @param ref Task ID or reviewed snapshot.
   * @param description Replacement text.
   * @param options Optional version guard.
   * @returns The updated task.
   */
  public edit(
    ref: TaskRef,
    description: string,
    options?: VersionOptions
  ): Task {
    const text = clean(description);
    return write(this.#db, () => {
      const {id, task} = this.#resolveTarget(
        ref,
        options,
        'Task changed during editing'
      );
      this.#db.prepare('UPDATE tasks SET description = ? WHERE uuid = ?')
        .run(text, task.uuid);
      return this.#getByNumber(id);
    });
  }

  /**
   * Delete one task.
   *
   * @param ref Task ID or reviewed snapshot.
   * @param options Optional version guard.
   * @returns The task immediately before deletion.
   */
  public remove(ref: TaskRef, options?: VersionOptions): Task {
    return write(this.#db, () => {
      const {id, task} = this.#resolveTarget(ref, options);
      this.#db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?')
        .run(this.#cwd, id);
      return task;
    });
  }

  /**
   * Delete tasks atomically.
   *
   * @param refs Task IDs or reviewed snapshots.
   * @returns Deleted tasks in input order.
   */
  public removeMany(refs: readonly TaskRef[]): Task[] {
    return write(this.#db, () => {
      const statement = this.#db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
      return refs.map(ref => {
        const {id, task} = this.#resolveTarget(ref);
        statement.run(this.#cwd, id);
        return task;
      });
    });
  }

  /**
   * Move a task between lists on the same connection.
   *
   * @param ref Task ID or reviewed snapshot.
   * @param target Destination list.
   * @param options Optional version guard.
   * @returns The task at its destination.
   * @throws If the destination belongs to another Tasks instance.
   */
  public move(ref: TaskRef, target: TaskList, options?: VersionOptions): Task {
    if (!(#db in target) || target.#db !== this.#db) {
      throw new Error('Destination belongs to a different Tasks instance');
    }
    const db = this.#db;
    return write(db, () => {
      const {task} = this.#resolveTarget(ref, options, 'Task changed before move');
      if (this.#cwd === target.#cwd) {
        return task;
      }
      const next = nextId(db, target.#cwd);
      db.prepare('UPDATE tasks SET cwd = ?, id = ? WHERE uuid = ?')
        .run(target.#cwd, next, task.uuid);
      return target.#getByNumber(next);
    });
  }

  #insert(text: string): Task {
    return this.#getByNumber(insert(this.#db, this.#cwd, text));
  }

  #getByNumber(id: number, options: VersionOptions = {}): Task {
    const db = this.#db;
    const cwd = this.#cwd;
    checkOptions(options);
    const {ifVersion: expected} = options;
    const task = db.prepare('SELECT * FROM tasks WHERE cwd IS ? AND id = ?').get(cwd, id);
    if (!task) {
      throw new TaskNotFoundError(cwd, id.toString(36));
    }
    if (expected !== undefined && task.version !== expected) {
      throw new VersionConflictError(
        {cwd, id: id.toString(36), version: expected},
        task.version as string
      );
    }
    return taskFromRow(task);
  }

  // Resolve inside the write transaction, including for no-op mutations.
  #resolveTarget(
    ref: TaskRef,
    options: VersionOptions = {},
    message?: string
  ): {id: number; task: Task} {
    const db = this.#db;
    const cwd = this.#cwd;
    checkOptions(options);
    if (typeof ref !== 'object' || !ref) {
      const id = parseId(ref);
      return {id, task: this.#getByNumber(id, options)};
    }
    if (ref.cwd !== cwd) {
      throw new Error('Task belongs to a different list');
    }
    const id = parseId(ref.id);
    const row = db.prepare('SELECT * FROM tasks WHERE cwd IS ? AND id = ?').get(cwd, id);
    if (row?.uuid !== ref.uuid || row.version !== ref.version) {
      const actual = (row?.version as string | undefined) ?? null;
      throw new VersionConflictError(ref, actual, message ? {message} : {});
    }
    if (options.ifVersion !== undefined && options.ifVersion !== ref.version) {
      const expected = {cwd, id: ref.id, version: options.ifVersion};
      throw new VersionConflictError(expected, ref.version);
    }
    return {id, task: taskFromRow(row)};
  }
}
