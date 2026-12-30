import * as storage from './database.js';
import {realpath, stat} from 'node:fs/promises';
import path from 'node:path';

export {databasePath} from './database.js';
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

/** One directory or the global list, bound to a Tasks connection. */
export interface TaskList extends TaskQuery {
  readonly cwd: string | null;

  /** Read a task by base36 ID, optionally checking its version. */
  get(id: string, options?: VersionOptions): Task;

  /** Create a task using the lowest available ID. */
  add(description: string): Task;

  /** Create tasks atomically and return them in input order. */
  addMany(descriptions: readonly string[]): Task[];

  /** Replace the description, checking any supplied snapshot or version. */
  edit(ref: TaskRef, description: string, options?: VersionOptions): Task;

  /** Delete a task and return its last snapshot. */
  remove(ref: TaskRef, options?: VersionOptions): Task;

  /** Delete tasks atomically and return snapshots in input order. */
  removeMany(refs: readonly TaskRef[]): Task[];

  /** Move to another list owned by the same Tasks instance. */
  move(ref: TaskRef, target: TaskList, options?: VersionOptions): Task;
}

/** Own a single connection shared by all scoped views and watchers. */
export class Tasks implements Disposable {
  public readonly current: TaskList;
  public readonly global: TaskList;
  public readonly all: TaskQuery;

  readonly #db: storage.DB;
  readonly #cwd: string;
  readonly #closed = new AbortController();
  readonly #lists = new WeakSet<TaskList>();

  private constructor(db: storage.DB, cwd: string) {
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
    return new Tasks(await storage.openTasks(options), cwd);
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

  #query(cwd: string | null | undefined): TaskQuery {
    const db = this.#db;
    return {
      count: () => storage.count(db, cwd),
      list: options => storage.list(db, cwd, options),
      snapshot: options => storage.snapshot(db, cwd, options),
      find: query => storage.find(db, cwd, query),
      changes: options => storage.changes(db, cwd, options),
      watch: (options = {}): AsyncGenerator<TaskChange> => {
        storage.checkOptions(options);
        const closed = this.#closed.signal;
        const signal = options.signal ?
          AbortSignal.any([closed, options.signal]) :
          closed;
        return storage.watch(db, cwd, {...options, signal});
      },
    };
  }

  #list(cwd: string | null): TaskList {
    const db = this.#db;
    const view: TaskList = {
      ...this.#query(cwd),
      cwd,
      get: (id, options) => storage.get(db, cwd, id, options),
      add: text => storage.add(db, cwd, text),
      addMany: texts => storage.addMany(db, cwd, texts),
      edit: (ref, text, options) => storage.edit(db, {cwd, ref, options}, text),
      remove: (ref, options) => storage.remove(db, cwd, ref, options),
      removeMany: refs => storage.removeMany(db, cwd, refs),
      move: (ref, target, options) => {
        if (!this.#lists.has(target)) {
          throw new Error('Destination belongs to a different Tasks instance');
        }
        return storage.move(db, {cwd, ref, options}, target.cwd);
      },
    };
    this.#lists.add(view);
    return Object.freeze(view);
  }
}
