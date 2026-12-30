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
  id: number;
  cwd: string | null;
  created: string;
  description: string;
}

// SQLite initializes user_version to zero, including for our original schema.
const SCHEMA_VERSION = 0;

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

/**
 * Open or initialize the task database.
 *
 * @param file Database path.
 * @returns An open SQLite connection.
 * @throws If the schema version is unsupported.
 */
export async function openTasks(
  file = databasePath()
): Promise<sqlite.DatabaseSync> {
  await mkdir(path.dirname(file), {recursive: true});
  const db = new Database(file, {timeout: 5000});
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`Unsupported task database schema version: ${version}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER NOT NULL CHECK(id >= 0),
      cwd TEXT,
      created TEXT NOT NULL,
      description TEXT NOT NULL,
      UNIQUE(cwd, id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS global_id ON tasks(id) WHERE cwd IS NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS task_search USING fts5(
      description, content='tasks', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS tasks_insert AFTER INSERT ON tasks BEGIN
      INSERT INTO task_search(rowid, description)
        VALUES (new.rowid, new.description);
    END;
    CREATE TRIGGER IF NOT EXISTS tasks_delete AFTER DELETE ON tasks BEGIN
      INSERT INTO task_search(task_search, rowid, description)
        VALUES ('delete', old.rowid, old.description);
    END;
    CREATE TRIGGER IF NOT EXISTS tasks_update AFTER UPDATE OF description ON tasks BEGIN
      INSERT INTO task_search(task_search, rowid, description)
        VALUES ('delete', old.rowid, old.description);
      INSERT INTO task_search(rowid, description)
        VALUES (new.rowid, new.description);
    END;
  `);
  return db;
}

type DB = Awaited<ReturnType<typeof openTasks>>;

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
 * @returns The matching task.
 * @throws For an unknown ID.
 */
export function get(db: DB, cwd: string | null, id: number): Task {
  const task = db.prepare('SELECT * FROM tasks WHERE cwd IS ? AND id = ?').get(cwd, id);
  if (!task) {
    throw new Error(`No task ${id.toString(36)} in this list`);
  }
  return task as unknown as Task;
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
  let id = 0;
  for (const row of db.prepare('SELECT id FROM tasks WHERE cwd IS ? ORDER BY id').iterate(cwd)) {
    if (row.id !== id) {
      break;
    }
    id++;
  }
  db.prepare('INSERT INTO tasks (id, cwd, created, description) VALUES (?, ?, ?, ?)')
    .run(id, cwd, created, description);
  return id;
}

export interface WatchOptions {
  /** Database file. Defaults to the configured task database. */
  file?: string;

  /** Milliseconds between checks. Defaults to 500. */
  poll?: number;

  /** Abort to stop watching. */
  signal?: AbortSignal;

  /** Called once the initial snapshot is complete. */
  onReady?(): void;
}

export interface TaskChange {
  action: 'ad' | 'rm' | 'ed';
  task: Task;
}

/**
 * Index tasks for watch comparisons. Edits preserve creation time,
 * while a new task can reuse a deleted task's ID.
 *
 * @param tasks Tasks visible to the watcher.
 * @returns Tasks keyed by scope, ID and creation time.
 */
function snapshot(tasks: Task[]): Map<string, Task> {
  const result = new Map<string, Task>();
  for (const task of tasks) {
    const {cwd, id, created} = task;
    result.set(JSON.stringify([cwd, id, created]), task);
  }
  return result;
}

/**
 * Watch commits from other connections using a dedicated SQLite connection.
 * Changes between polls are coalesced. The initial list is not emitted.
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
  const version = db.prepare('PRAGMA data_version');
  let previous = version.get()?.data_version;
  let seen = snapshot(list(db, cwd));
  onReady?.();
  while (!signal?.aborted) {
    try {
      await delay(poll, undefined, {signal});
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      throw error;
    }
    const current = version.get()?.data_version;
    if (current === previous) {
      continue;
    }
    previous = current;
    const next = snapshot(list(db, cwd));
    // Report a removal before any new task reusing the same ID.
    for (const [key, old] of seen) {
      if (signal?.aborted) {
        return;
      }
      const task = next.get(key);
      if (!task) {
        yield {action: 'rm', task: old};
      } else if (old.description !== task.description) {
        yield {action: 'ed', task};
      }
    }
    for (const [key, task] of next) {
      if (signal?.aborted) {
        return;
      }
      if (!seen.has(key)) {
        yield {action: 'ad', task};
      }
    }
    seen = next;
  }
}
