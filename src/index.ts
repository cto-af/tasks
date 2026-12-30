import * as crypto from 'node:crypto';
import * as sqlite from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import envPaths from 'env-paths';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';

// Earlier Node 26 releases and their typings use the original name.
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for early Node 26
const {Database = sqlite.DatabaseSync} = sqlite as typeof sqlite & {
  Database?: typeof sqlite.DatabaseSync;
};

export interface Task {
  /** Stable identity across edits and moves. */
  readonly uuid: string;

  /** Opaque token replaced on each edit or move. */
  readonly version: string;

  /** Original creator, or null when unknown. */
  readonly author: string | null;
  id: number;
  cwd: string | null;
  created: string;
  description: string;
}

const SCHEMA_VERSION = 3;
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for Node 26.0
const newUUID = crypto.randomUUIDv7 ?? crypto.randomUUID;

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
 * Serialize a synchronous write transaction.
 *
 * @param db Open task database.
 * @param action Synchronous work to commit.
 * @returns The result of the callback.
 * @throws If the transaction fails.
 */
export function write<T>(db: DB, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Open or initialize the task database.
 *
 * @param file Database path.
 * @param author Writer for this connection. Defaults to T_AUTHOR or USER.
 * @returns An open SQLite connection.
 * @throws If the schema version is unsupported.
 */
export async function openTasks(
  file = databasePath(),
  author = process.env.T_AUTHOR || process.env.USER
): Promise<sqlite.DatabaseSync> {
  await mkdir(path.dirname(file), {recursive: true});
  const db = new Database(file, {timeout: 5000});
  try {
    const actor = author?.trim() || null;
    db.function('task_actor', () => actor);
    const version = db.prepare('PRAGMA user_version');
    if (version.get()?.user_version !== SCHEMA_VERSION) {
      write(db, () => {
        // Another process may have upgraded while we waited for the lock.
        const current = version.get()?.user_version;
        if (current === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get()) {
          initialize(db);
        } else if (current !== SCHEMA_VERSION) {
          throw new Error(`Unsupported task database schema version: ${current}`);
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

/**
 * Read tasks in creation order.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param search Optional SQLite FTS5 expression matching descriptions.
 * @returns Matching tasks.
 */
export function list(
  db: DB,
  cwd: string | null | undefined,
  search?: string
): Task[] {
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
  return query.all(...params) as unknown as Task[];
}

/**
 * Look up one task.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param id Numeric task ID.
 * @param expected Optional version required by the caller.
 * @returns The matching task.
 * @throws For an unknown ID or stale version.
 */
export function get(
  db: DB,
  cwd: string | null,
  id: number,
  expected?: string
): Task {
  const task = db.prepare('SELECT * FROM tasks WHERE cwd IS ? AND id = ?').get(cwd, id);
  if (!task) {
    throw new Error(`No task ${id.toString(36)} in this list`);
  }
  if (expected !== undefined && task.version !== expected) {
    throw new Error(`Version conflict for task ${id.toString(36)}`);
  }
  return task as unknown as Task;
}

function nextId(db: DB, cwd: string | null): number {
  let id = 0;
  for (const row of db.prepare('SELECT id FROM tasks WHERE cwd IS ? ORDER BY id').iterate(cwd)) {
    if (row.id !== id) {
      break;
    }
    id++;
  }
  return id;
}

/**
 * Allocate the first free ID inside a write transaction.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @param description Task text.
 * @param created UTC creation timestamp.
 * @returns The allocated ID.
 */
export function insert(
  db: DB,
  cwd: string | null,
  description: string,
  created = Temporal.Now.instant().toString({fractionalSecondDigits: 3})
): number {
  const id = nextId(db, cwd);
  db.prepare(`INSERT INTO tasks (id, cwd, created, description, uuid, author)
    VALUES (?, ?, ?, ?, ?, task_actor())`)
    .run(id, cwd, created, description, newUUID());
  return id;
}

/**
 * Move a task within a write transaction, preserving its UUID and timestamp.
 *
 * @param db Open task database.
 * @param task Task read within this transaction.
 * @param target Destination directory.
 * @returns Destination ID.
 * @throws If the task changed before the move.
 */
export function move(db: DB, task: Task, target: string): number {
  if (task.cwd === target) {
    return task.id;
  }
  const next = nextId(db, target);
  const result = db.prepare(`UPDATE tasks SET cwd = ?, id = ?
    WHERE uuid = ? AND version = ?`)
    .run(target, next, task.uuid, task.version);
  if (!result.changes) {
    throw new Error('Task changed before move');
  }
  return next;
}

export interface WatchOptions {
  /** Emit current tasks as additions before following changes. */
  initial?: boolean;

  /** Replay changes after this revision before following live updates. */
  since?: number;

  /** Database file. Defaults to the configured task database. */
  file?: string;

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
  return db.prepare('SELECT coalesce(max(revision), 0) AS rev FROM task_changes')
    .get()?.rev as number;
}

function readChanges(
  db: DB,
  cwd: string | null | undefined,
  cursor: number,
  initial: boolean
): TaskChange[] {
  const scope = cwd === undefined ? '' : 'AND cwd IS ?';
  // The latest event per UUID in this scope determines membership at cursor.
  const filter = initial ?
    `revision IN (
      SELECT max(revision) FROM task_changes
      WHERE revision <= ? ${scope} GROUP BY uuid
    ) AND action != 'rm'` :
    `revision > ? ${scope}`;
  const query = db.prepare(`
    SELECT * FROM task_changes WHERE ${filter} ORDER BY revision
  `);
  const rows = query.all(...(cwd === undefined ? [cursor] : [cursor, cwd]));
  return rows.map(({revision: rev, changed, action, actor, ...task}) => ({
    revision: rev,
    changed,
    actor,
    action: initial ? 'ad' : action,
    task,
  })) as unknown as TaskChange[];
}

/**
 * Read task snapshots in revision order, including removed tasks.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param since Exclusive lower bound on revision numbers.
 * @returns Changes in the selected scope.
 * @throws If the revision is not a nonnegative safe integer.
 */
export function changes(
  db: DB,
  cwd: string | null | undefined,
  since: number
): TaskChange[] {
  if (!Number.isSafeInteger(since) || since < 0) {
    throw new RangeError('Invalid revision');
  }
  return readChanges(db, cwd, since, false);
}

/**
 * Replay a snapshot or changes if requested, then follow new revisions.
 *
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @param options Database, polling and cancellation settings.
 * @yields Added or edited tasks, or the last known value of removed tasks.
 */
export async function *watch(
  cwd: string | null | undefined,
  options: WatchOptions = {}
): AsyncGenerator<TaskChange> {
  const {file, poll = 500, signal, onReady} = options;
  using db = await openTasks(file);
  const {initial, since} = options;
  if (initial && since !== undefined) {
    throw new Error('Cannot combine initial and since');
  }
  let cursor = since ?? revision(db);
  let batch: TaskChange[] = [];
  if (initial) {
    batch = readChanges(db, cwd, cursor, true);
  } else if (since !== undefined) {
    batch = changes(db, cwd, since);
  }
  onReady?.();
  while (!signal?.aborted) {
    for (const change of batch) {
      if (signal?.aborted) {
        return;
      }
      // A scoped snapshot can end before the database-wide cursor.
      cursor = Math.max(cursor, change.revision);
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
    batch = changes(db, cwd, cursor);
  }
}
