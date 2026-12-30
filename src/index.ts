import * as sqlite from 'node:sqlite';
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
 */
export async function openTasks(
  file = databasePath()
): Promise<sqlite.DatabaseSync> {
  await mkdir(path.dirname(file), {recursive: true});
  const db = new Database(file, {timeout: 5000});
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER NOT NULL CHECK(id >= 0),
      cwd TEXT,
      created TEXT NOT NULL,
      description TEXT NOT NULL,
      UNIQUE(cwd, id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS global_id ON tasks(id) WHERE cwd IS NULL;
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
 * Read tasks in creation order.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks. Use undefined for all lists.
 * @returns Matching tasks.
 */
export function list(db: DB, cwd: string | null | undefined): Task[] {
  const query = db.prepare(`
    SELECT * FROM tasks ${cwd === undefined ? '' : 'WHERE cwd IS ?'}
    ORDER BY created, rowid
  `);
  return query.all(...(cwd === undefined ? [] : [cwd])) as unknown as Task[];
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
