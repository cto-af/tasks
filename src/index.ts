import {Connection, Query, type TaskQuery} from './query.js';
import {type DB, assertOpen, checkOptions, openTaskDatabase, revision, write} from './storage.js';
import {realpath, stat} from 'node:fs/promises';
import {TaskList} from './tasklist.js';
import path from 'node:path';

export {TaskList, type TaskQuery};
export {databasePath} from './storage.js';
export * from './errors.js';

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

export interface TaskChange {
  /** Identity responsible for this change, or null when unknown. */
  actor: string | null;
  revision: number;
  changed: string;
  action: 'ad' | 'rm' | 'ed';
  task: Task;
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

/** Own a single connection shared by all scoped views and watchers. */
export class Tasks implements Disposable {
  readonly #connection: Connection;
  readonly #cwd: string;
  readonly #closed = new AbortController();
  #current?: TaskList;
  #global?: TaskList;
  #all?: TaskQuery;

  private constructor(db: DB, cwd: string) {
    this.#connection = new Connection(db, this.#closed.signal);
    this.#cwd = cwd;
  }

  /** Tasks in the working directory captured at open time. */
  public get current(): TaskList {
    assertOpen(this.#connection.db);
    this.#current ??= new TaskList(this.#connection, this.#cwd);
    return this.#current;
  }

  /** The global task list. */
  public get global(): TaskList {
    assertOpen(this.#connection.db);
    this.#global ??= new TaskList(this.#connection, null);
    return this.#global;
  }

  /** Read-only view across all lists. */
  public get all(): TaskQuery {
    assertOpen(this.#connection.db);
    this.#all ??= new Query(this.#connection, undefined);
    return this.#all;
  }

  /**
   * Capture the working directory and open a task database.
   *
   * @param options Database path and writer identity.
   * @returns A disposable owner of all list views.
   */
  public static async open(options: TasksOptions = {}): Promise<Tasks> {
    checkOptions(options, ['file', 'author'], arguments.length > 1);
    const cwd = process.cwd();
    return new Tasks(await openTaskDatabase(options), cwd);
  }

  /**
   * Select an existing directory relative to the captured working directory.
   *
   * @param dir Absolute or relative directory path.
   * @returns A view of the canonical directory.
   * @throws If the path is missing or is not a directory.
   */
  public async directory(dir: string): Promise<TaskList> {
    assertOpen(this.#connection.db);
    const target = path.resolve(this.#cwd, dir);
    if (!(await stat(target)).isDirectory()) {
      throw new TypeError(`Expected a directory: ${dir}`);
    }
    const cwd = await realpath(target);
    assertOpen(this.#connection.db);
    return new TaskList(this.#connection, cwd);
  }

  /**
   * Select the list recorded in a snapshot without consulting the filesystem.
   *
   * @param task Task whose stored scope selects the list.
   * @returns A list on this connection, even if the directory was deleted.
   * @throws If the stored scope is neither null nor an absolute path.
   */
  public listFor(task: Task): TaskList {
    assertOpen(this.#connection.db);
    const {cwd} = task;
    if (cwd === null) {
      return this.global;
    }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
      throw new TypeError('Expected an absolute task directory or null');
    }
    return cwd === this.#cwd ?
      this.current :
      new TaskList(this.#connection, cwd);
  }

  /**
   * Read the database-wide cursor.
   *
   * @returns The latest revision, including changes outside the current list.
   */
  public revision(): number {
    return revision(this.#connection.db);
  }

  /**
   * Prune history across all lists, or preview the number of changes.
   *
   * @param options Retention period and preview mode.
   * @returns Number of eligible changes.
   * @throws If the retention period is invalid.
   */
  public prune(options: PruneOptions = {}): number {
    checkOptions(options, ['days', 'dryRun'], arguments.length > 1);
    const {db} = this.#connection;
    const {days = 30, dryRun = false} = options;
    if (!Number.isSafeInteger(days) || days < 0 || days > 365000) {
      throw new RangeError('Expected 0 to 365000 retention days');
    }
    const cutoff = Temporal.Now.instant().subtract({hours: days * 24})
      .toString({fractionalSecondDigits: 3});
    return write(db, () => {
      // Stop at the first retained event even if the system clock moved back.
      const head = this.revision();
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

  /** Stop watchers and close the shared connection. Safe to call repeatedly. */
  public close(): void {
    if (this.#connection.db.isOpen) {
      this.#closed.abort();
      this.#connection.db.close();
    }
  }

  public [Symbol.dispose](): void {
    this.close();
  }
}
