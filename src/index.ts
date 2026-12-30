import * as sqlite from 'node:sqlite';
import {
  ExpiredRevisionError,
  TaskNotFoundError,
  UnsupportedSchemaError,
  VersionConflictError,
} from './errors.js';
import {clean, insert, nextId, write} from './storage.js';
import {mkdir, realpath, stat} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import envPaths from 'env-paths';
import path from 'node:path';

export * from './errors.js';

// Earlier Node 26 releases and their typings use the original name.
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for early Node 26
const {Database = sqlite.DatabaseSync} = sqlite as typeof sqlite & {
  Database?: typeof sqlite.DatabaseSync;
};

/** An immutable snapshot of a task at one version. */
export interface Task {
  /** Stable identity across edits and moves. */
  readonly uuid: string;

  /** Opaque token replaced on each edit or move. */
  readonly version: string;

  /** Original creator, or null when unknown. */
  readonly author: string | null;

  /** Lowercase base36 ID, unique within the current list. */
  readonly id: string;
  readonly cwd: string | null;
  readonly created: string;
  readonly description: string;
}

/** A base36 ID, or a reviewed task carrying its own concurrency guard. */
export type TaskRef = string | Pick<Task, 'cwd' | 'id' | 'uuid' | 'version'>;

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

type DB = sqlite.DatabaseSync;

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

export interface TasksOptions {
  /** SQLite filename. Defaults to databasePath(). */
  file?: string;

  /** Writer for this connection. Defaults to T_AUTHOR or USER. */
  author?: string;
}

export interface ListOptions {
  /** SQLite FTS5 expression matching descriptions. */
  search?: string;
}

export interface VersionOptions {
  /** Require this version before reading or mutating a task. */
  ifVersion?: string;
}

export interface ChangesOptions {
  /** Exclusive revision cursor. Omit to read all retained history. */
  since?: number;
}

export interface PruneOptions {
  /** Retention in 24-hour periods. Defaults to 30. Zero removes all history. */
  days?: number;

  /** Only count eligible records. Defaults to false. */
  dryRun?: boolean;
}

// Reject old positional arguments before silently ignoring a guard or dry run.
function checkOptions(options: object, extra = false): void {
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

/**
 * Count tasks without loading their descriptions.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @returns Number of matching tasks.
 */
export function count(db: DB, cwd: string | null | undefined): number {
  const sql = 'SELECT COUNT(*) AS total FROM tasks';
  const row = cwd === undefined ?
    db.prepare(sql).get() :
    db.prepare(`${sql} WHERE cwd IS ?`).get(cwd);
  return row?.total as number;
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
 * Read tasks in creation order.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param options Optional full-text search filter.
 * @returns Matching tasks.
 */
export function list(
  db: DB,
  cwd: string | null | undefined,
  options: ListOptions = {}
): Task[] {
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
 * Search task descriptions in creation order.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param query SQLite FTS5 expression.
 * @returns Matching tasks.
 */
export function find(
  db: DB,
  cwd: string | null | undefined,
  query: string
): Task[] {
  return list(db, cwd, {search: query});
}

function getByNumber(
  db: DB,
  cwd: string | null,
  id: number,
  options: VersionOptions = {}
): Task {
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

/**
 * Look up one task.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param id Base36 task ID.
 * @param options Optional version guard.
 * @returns The matching task.
 * @throws For an unknown ID or stale version.
 */
export function get(
  db: DB,
  cwd: string | null,
  id: string,
  options: VersionOptions = {}
): Task {
  return getByNumber(db, cwd, parseId(id), options);
}

/**
 * Create a task and return its stored state.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param description Task text.
 * @returns The newly created task.
 */
export function add(db: DB, cwd: string | null, description: string): Task {
  const text = clean(description);
  return write(db, () => getByNumber(db, cwd, insert(db, cwd, text)));
}

/**
 * Create a batch atomically, in input order.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param descriptions Task texts.
 * @returns The created tasks in input order.
 */
export function addMany(
  db: DB,
  cwd: string | null,
  descriptions: readonly string[]
): Task[] {
  const texts = descriptions.map(clean);
  return write(db, () => texts.map(text => {
    const id = insert(db, cwd, text);
    return getByNumber(db, cwd, id);
  }));
}

interface Mutation {
  cwd: string | null;
  ref: TaskRef;
  options?: VersionOptions | undefined;
}

// Resolve inside the write transaction, including for no-op mutations.
function resolveTarget(
  db: DB,
  {cwd, ref, options = {}}: Mutation,
  message?: string
): {id: number; task: Task} {
  checkOptions(options);
  if (typeof ref !== 'object' || !ref) {
    const id = parseId(ref);
    return {id, task: getByNumber(db, cwd, id, options)};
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

function editInList(db: DB, source: Mutation, description: string): Task {
  const text = clean(description);
  return write(db, () => {
    const {id, task} = resolveTarget(db, source, 'Task changed during editing');
    db.prepare('UPDATE tasks SET description = ? WHERE uuid = ?')
      .run(text, task.uuid);
    return getByNumber(db, source.cwd, id);
  });
}

/**
 * Update the reviewed task after the editor has finished.
 *
 * @param db Open task database.
 * @param task Previously read task.
 * @param description Replacement text.
 * @returns The updated task with its current version.
 */
export function edit(db: DB, task: Task, description: string): Task {
  return editInList(db, {cwd: task.cwd, ref: task}, description);
}

/**
 * Remove a task, checking the snapshot or explicit version if supplied.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param ref Base36 ID or reviewed task.
 * @param options Optional version guard.
 * @returns The task immediately before deletion.
 */
export function remove(
  db: DB,
  cwd: string | null,
  ref: TaskRef,
  options: VersionOptions = {}
): Task {
  return write(db, () => {
    const {id, task} = resolveTarget(db, {cwd, ref, options});
    db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?').run(cwd, id);
    return task;
  });
}

/**
 * Remove a batch atomically. Missing, repeated or stale tasks abort the batch.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param refs Base36 IDs or reviewed tasks.
 * @returns Pre-deletion snapshots in input order.
 */
export function removeMany(
  db: DB,
  cwd: string | null,
  refs: readonly TaskRef[]
): Task[] {
  return write(db, () => {
    const statement = db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
    return refs.map(ref => {
      const {id, task} = resolveTarget(db, {cwd, ref});
      statement.run(cwd, id);
      return task;
    });
  });
}

function moveInList(db: DB, source: Mutation, target: string | null): Task {
  return write(db, () => {
    const {task} = resolveTarget(db, source, 'Task changed before move');
    if (source.cwd === target) {
      return task;
    }
    const next = nextId(db, target);
    db.prepare('UPDATE tasks SET cwd = ?, id = ? WHERE uuid = ?')
      .run(target, next, task.uuid);
    return getByNumber(db, target, next);
  });
}

/**
 * Move a reviewed task atomically, preserving its UUID and timestamp.
 *
 * @param db Open task database.
 * @param task Previously read task.
 * @param target Destination directory or null for the global list.
 * @returns Task at its destination.
 */
export function move(db: DB, task: Task, target: string | null): Task {
  return moveInList(db, {cwd: task.cwd, ref: task}, target);
}

export interface WatchOptions extends ChangesOptions {
  /** Emit current tasks as additions before following changes. */
  initial?: boolean;

  /** Milliseconds between checks. Defaults to 500. */
  poll?: number;

  /** Abort to stop watching. */
  signal?: AbortSignal;

  /** Called once the initial revision is captured. */
  onReady?(): void;
}

export interface TaskChange {
  /** Identity responsible for this change, or null when unknown. */
  actor: string | null;
  revision: number;
  changed: string;
  action: 'ad' | 'rm' | 'ed';
  task: Task;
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
  checkOptions(options, arguments.length > 2);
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

/** A scoped task list and the database-wide cursor for resuming from it. */
export interface TaskSnapshot {
  readonly tasks: Task[];
  readonly revision: number;
}

/**
 * Read tasks and their corresponding revision atomically.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param options Optional full-text search filter.
 * @returns Tasks in creation order and an exclusive replay cursor.
 */
export function snapshot(
  db: DB,
  cwd: string | null | undefined,
  options: ListOptions = {}
): TaskSnapshot {
  return withRevision(db, head => ({
    tasks: list(db, cwd, options),
    revision: head,
  }));
}

function readBatch(
  db: DB,
  cwd: string | null | undefined,
  {since}: ChangesOptions,
  initial = false
): {head: number; events: TaskChange[]} {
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

/**
 * Read retained snapshots after an optional exclusive revision.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param options Optional exclusive revision cursor.
 * @returns Changes in revision order.
 * @throws If the cursor is invalid or expired.
 */
export function changes(
  db: DB,
  cwd: string | null | undefined,
  options: ChangesOptions = {}
): TaskChange[] {
  checkOptions(options);
  return readBatch(db, cwd, options).events;
}

/**
 * Replay a snapshot or changes, then follow new revisions on this connection.
 * Keep the connection open until iteration ends. The caller owns it.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param options Replay, polling and cancellation settings.
 * @throws If initial and since are both supplied or the cursor is invalid.
 * @yields Added or edited tasks, or the last known value of removed tasks.
 */
export async function *watch(
  db: DB,
  cwd: string | null | undefined,
  options: WatchOptions = {}
): AsyncGenerator<TaskChange> {
  checkOptions(options);
  const {initial, since, poll = 500, signal, onReady} = options;
  if (initial && since !== undefined) {
    throw new Error('Cannot combine initial and since');
  }
  let batch = initial || since !== undefined ?
    readBatch(db, cwd, options, initial) :
    {head: revision(db), events: []};
  let cursor = since ?? batch.head;
  onReady?.();
  while (!signal?.aborted) {
    // Advance even when all the changes belong to other directories.
    cursor = Math.max(cursor, batch.head);
    for (const change of batch.events) {
      if (signal?.aborted) {
        return;
      }
      yield change;
    }
    try {
      await delay(poll, undefined, {signal});
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      throw error;
    }
    // Materialize each batch before yielding so slow readers hold no lock.
    batch = readBatch(db, cwd, {since: cursor});
  }
}

/** Read-only operations shared by individual lists and the combined view. */
export interface TaskQuery {
  count(): number;
  list(options?: ListOptions): Task[];

  /** Read the list and a matching database-wide revision atomically. */
  snapshot(options?: ListOptions): TaskSnapshot;

  /** Search descriptions using a SQLite FTS5 expression. */
  find(query: string): Task[];

  /** Read retained history after an optional exclusive revision. */
  changes(options?: ChangesOptions): TaskChange[];
  watch(options?: WatchOptions): AsyncGenerator<TaskChange>;
}

/** One directory or the global list, bound to a Tasks connection. */
export interface TaskList extends TaskQuery {
  readonly cwd: string | null;
  get(id: string, options?: VersionOptions): Task;
  add(description: string): Task;
  addMany(descriptions: readonly string[]): Task[];
  edit(ref: TaskRef, description: string, options?: VersionOptions): Task;
  remove(ref: TaskRef, options?: VersionOptions): Task;
  removeMany(refs: readonly TaskRef[]): Task[];

  /** Move to another list owned by the same Tasks instance. */
  move(ref: TaskRef, target: TaskList, options?: VersionOptions): Task;
}

/** Own a single connection shared by all scoped views and watchers. */
export class Tasks implements Disposable {
  public readonly current: TaskList;
  public readonly global: TaskList;
  public readonly all: TaskQuery;

  readonly #db: DB;
  readonly #cwd: string;
  readonly #closed = new AbortController();
  readonly #lists = new WeakSet<TaskList>();

  private constructor(db: DB, cwd: string) {
    this.#db = db;
    this.#cwd = cwd;
    this.current = this.#list(cwd);
    this.global = this.#list(null);
    this.all = Object.freeze(this.#query(undefined));
  }

  /**
   * Capture the working directory and open a task database.
   *
   * @param options Database path and writer identity.
   * @returns A disposable owner of all list views.
   */
  public static async open(options: TasksOptions = {}): Promise<Tasks> {
    const cwd = process.cwd();
    return new Tasks(await openTasks(options), cwd);
  }

  /**
   * Select an existing directory relative to the captured working directory.
   *
   * @param dir Absolute or relative directory path.
   * @returns A view of the canonical directory.
   * @throws If the path is missing or is not a directory.
   */
  public async directory(dir: string): Promise<TaskList> {
    const target = path.resolve(this.#cwd, dir);
    if (!(await stat(target)).isDirectory()) {
      throw new Error(`Expected a directory: ${dir}`);
    }
    return this.#list(await realpath(target));
  }

  /**
   * Read the database-wide cursor.
   *
   * @returns The latest revision, including changes outside the current list.
   */
  public revision(): number {
    return revision(this.#db);
  }

  /**
   * Prune history across all lists, or preview the number of changes.
   *
   * @param options Retention period and preview mode.
   * @returns Number of eligible changes.
   */
  public prune(options: PruneOptions = {}): number {
    checkOptions(options, arguments.length > 1);
    return prune(this.#db, options);
  }

  /** Stop watchers and close the shared connection. Safe to call repeatedly. */
  public close(): void {
    if (this.#db.isOpen) {
      this.#closed.abort();
      this.#db.close();
    }
  }

  public [Symbol.dispose](): void {
    this.close();
  }

  #query(cwd: string | null | undefined): TaskQuery {
    const db = this.#db;
    return {
      count: () => count(db, cwd),
      list: options => list(db, cwd, options),
      snapshot: options => snapshot(db, cwd, options),
      find: query => find(db, cwd, query),
      changes: options => changes(db, cwd, options),
      watch: (options = {}): AsyncGenerator<TaskChange> => {
        checkOptions(options);
        const closed = this.#closed.signal;
        const signal = options.signal ?
          AbortSignal.any([closed, options.signal]) :
          closed;
        return watch(db, cwd, {...options, signal});
      },
    };
  }

  #list(cwd: string | null): TaskList {
    const db = this.#db;
    const view: TaskList = {
      ...this.#query(cwd),
      cwd,
      get: (id, options) => get(db, cwd, id, options),
      add: text => add(db, cwd, text),
      addMany: texts => addMany(db, cwd, texts),
      edit: (ref, text, options) => editInList(db, {cwd, ref, options}, text),
      remove: (ref, options) => remove(db, cwd, ref, options),
      removeMany: refs => removeMany(db, cwd, refs),
      move: (ref, target, options) => {
        if (!this.#lists.has(target)) {
          throw new Error('Destination belongs to a different Tasks instance');
        }
        return moveInList(db, {cwd, ref, options}, target.cwd);
      },
    };
    this.#lists.add(view);
    return Object.freeze(view);
  }
}
