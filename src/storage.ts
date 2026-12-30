import * as crypto from 'node:crypto';
import type {DatabaseSync as DB} from 'node:sqlite';

// eslint-disable-next-line n/no-unsupported-features/node-builtins -- fallback for Node 26.0
const newUUID = crypto.randomUUIDv7 ?? crypto.randomUUID;

/**
 * Remove trailing line breaks from a task description.
 *
 * @param text Raw description.
 * @returns Description with embedded line breaks preserved.
 * @throws If the description is blank.
 */
export function clean(text: string): string {
  if (!text.trim()) {
    throw new Error('Empty task description');
  }
  let end = text.length;
  while (end && /[\r\n]/u.test(text.charAt(end - 1))) {
    end--;
  }
  return text.slice(0, end);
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
    .run(id, cwd, created, description, newUUID());
  return id;
}
