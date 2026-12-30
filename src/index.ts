import * as storage from './database.js';
import {realpath, stat} from 'node:fs/promises';
import path from 'node:path';

export {TaskList, databasePath} from './database.js';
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

/** A scoped task list and the database-wide cursor for resuming from it. */
export interface TaskSnapshot {
  readonly tasks: Task[];
  readonly revision: number;
}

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

  /** Read retained history after an optional exclusive revision. */
  changes(options?: ChangesOptions): TaskChange[];

  /** Replay or snapshot tasks and follow changes until stopped. */
  watch(options?: WatchOptions): AsyncGenerator<TaskChange>;
}

/** Own a single connection shared by all scoped views and watchers. */
export class Tasks implements Disposable {
  public readonly current: storage.TaskList;
  public readonly global: storage.TaskList;
  public readonly all: TaskQuery;

  readonly #db: storage.DB;
  readonly #cwd: string;
  readonly #closed = new AbortController();

  private constructor(db: storage.DB, cwd: string) {
    this.#db = db;
    this.#cwd = cwd;
    this.current = this.#list(cwd);
    this.global = this.#list(null);
    this.all = new storage.Query(db, undefined, this.#closed.signal);
  }

  /**
   * Capture the working directory and open a task database.
   *
   * @param options Database path and writer identity.
   * @returns A disposable owner of all list views.
   */
  public static async open(options: TasksOptions = {}): Promise<Tasks> {
    const cwd = process.cwd();
    return new Tasks(await storage.openTasks(options), cwd);
  }

  /**
   * Select an existing directory relative to the captured working directory.
   *
   * @param dir Absolute or relative directory path.
   * @returns A view of the canonical directory.
   * @throws If the path is missing or is not a directory.
   */
  public async directory(dir: string): Promise<storage.TaskList> {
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
    return storage.revision(this.#db);
  }

  /**
   * Prune history across all lists, or preview the number of changes.
   *
   * @param options Retention period and preview mode.
   * @returns Number of eligible changes.
   */
  public prune(options: PruneOptions = {}): number {
    storage.checkOptions(options, arguments.length > 1);
    return storage.prune(this.#db, options);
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

  #list(cwd: string | null): storage.TaskList {
    return storage.createList(this.#db, cwd, this.#closed.signal);
  }
}
