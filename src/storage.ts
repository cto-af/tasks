import * as sqlite from 'node:sqlite';
import {TasksClosedError, UnsupportedSchemaError} from './errors.js';
import type {Task} from './task.js';
import envPaths from 'env-paths';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {randomUUIDv7} from 'node:crypto';

// Earlier Node 26 releases and their typings use the original name.
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for early Node 26
const {Database = sqlite.DatabaseSync} = sqlite as typeof sqlite & {
  Database?: typeof sqlite.DatabaseSync;
};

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

export type DB = sqlite.DatabaseSync;

/**
 * Reject use of a closed connection before entering SQLite.
 *
 * @param db Task database.
 * @throws TasksClosedError if the owner has closed the connection.
 */
export function assertOpen(db: DB): void {
  if (!db.isOpen) {
    throw new TasksClosedError();
  }
}

/**
 * Normalize the numeric ID before freezing a fresh SQLite row.
 *
 * @param row Task columns returned by SQLite.
 * @returns An immutable task with a lowercase base36 ID.
 */
export function taskFromRow(
  row: {[key: string]: sqlite.SQLOutputValue}
): Task {
  row.id = (row.id as number).toString(36);
  return Object.freeze(row) as unknown as Task;
}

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
 * @param allowed Recognized option names for this operation.
 * @param extra Whether unexpected arguments were supplied.
 * @throws If options are invalid.
 */
export function checkOptions<T extends object>(
  options: T,
  allowed: readonly (keyof T)[],
  extra = false
): void {
  if (extra || !options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Expected a named options object');
  }
  for (const key of Reflect.ownKeys(options)) {
    if (!allowed.some(name => name === key)) {
      throw new TypeError(`Unknown option: ${String(key)}`);
    }
  }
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
  assertOpen(db);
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

export interface TasksOptions {
  /** SQLite filename. Defaults to databasePath(). */
  file?: string;

  /** Writer for this connection. Defaults to T_AUTHOR or USER. */
  author?: string;
}

/**
 * Open or initialize the task database.
 *
 * @param options Database path and writer identity.
 * @returns An open SQLite connection.
 * @throws If the schema version is unsupported.
 */
export async function openTaskDatabase(
  options: TasksOptions = {}
): Promise<sqlite.DatabaseSync> {
  const {
    file = databasePath(),
    author = process.env.T_AUTHOR || process.env.USER,
  } = options;
  await mkdir(path.dirname(file), {recursive: true});
  const db = new Database(file, {timeout: 5000});
  try {
    const actor = author?.trim() || null;
    db.function('task_actor', () => actor);
    // An empty SQLite file and the initial schema both have version zero.
    const schema = db.prepare(`
      SELECT user_version,
        EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tasks') AS ready,
        EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table') AS populated
      FROM pragma_user_version
    `);
    function needsInitialization(): boolean {
      const row = schema.get() as {
        user_version: number;
        ready: number;
        populated: number;
      };
      if (row.user_version !== SCHEMA_VERSION) {
        throw new UnsupportedSchemaError(row.user_version, SCHEMA_VERSION);
      }
      if (row.populated && !row.ready) {
        throw new Error('Not a task database');
      }
      return !row.ready;
    }
    if (needsInitialization()) {
      write(db, () => {
        // Another process may have initialized it while we waited for the lock.
        if (needsInitialization()) {
          initialize(db);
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
 * Read the latest change number across all scopes.
 *
 * @param db Open task database.
 * @returns The last revision, or zero for an empty history.
 */
export function revision(db: DB): number {
  assertOpen(db);
  // AUTOINCREMENT keeps the high-water mark even after a full prune.
  return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'task_changes'")
    .get()?.seq as number ?? 0;
}

/**
 * Remove trailing line breaks from a task description.
 *
 * @param text Raw description.
 * @returns Description with embedded line breaks preserved.
 * @throws If the description is blank.
 */
export function clean(text: string): string {
  if (!text.trim()) {
    throw new TypeError('Empty task description');
  }
  let end = text.length;
  while (end && /[\r\n]/u.test(text.charAt(end - 1))) {
    end--;
  }
  return text.slice(0, end);
}

/**
 * Find the lowest available ID inside a write transaction.
 *
 * @param db Open task database.
 * @param cwd Directory or null for global tasks.
 * @returns The first free ID.
 */
export function nextId(db: DB, cwd: string | null): number {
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
    .run(id, cwd, created, description, randomUUIDv7());
  return id;
}
