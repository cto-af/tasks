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

function watchScope(
  db: storage.DB,
  cwd: string | null | undefined,
  closed: AbortSignal,
  options: WatchOptions = {}
): AsyncGenerator<TaskChange> {
  storage.checkOptions(options);
  const signal = options.signal ?
    AbortSignal.any([closed, options.signal]) :
    closed;
  return storage.watch(db, cwd, {...options, signal});
}

// Keep list construction private to this module.
let createList: (
  db: storage.DB,
  cwd: string | null,
  closed: AbortSignal
) => TaskList;

/** One directory or the global list, bound to a Tasks connection. */
export class TaskList implements TaskQuery {
  readonly #db: storage.DB;
  readonly #cwd: string | null;
  readonly #closed: AbortSignal;

  static {
    createList = (db, cwd, closed): TaskList => new TaskList(db, cwd, closed);
  }

  private constructor(db: storage.DB, cwd: string | null, closed: AbortSignal) {
    this.#db = db;
    this.#cwd = cwd;
    this.#closed = closed;
    Object.freeze(this);
  }

  /** The directory for this list, or null for global tasks. */
  public get cwd(): string | null {
    return this.#cwd;
  }

  /**
   * Count tasks in this list.
   *
   * @returns The number of tasks.
   */
  public count(): number {
    return storage.count(this.#db, this.#cwd);
  }

  /**
   * List tasks oldest first.
   *
   * @param options Optional full-text filter.
   * @returns Matching tasks.
   */
  public list(options?: ListOptions): Task[] {
    return storage.list(this.#db, this.#cwd, options);
  }

  /**
   * Read the list and its database-wide revision atomically.
   *
   * @param options Optional full-text filter.
   * @returns Matching tasks and a cursor for subsequent changes.
   */
  public snapshot(options?: ListOptions): TaskSnapshot {
    return storage.snapshot(this.#db, this.#cwd, options);
  }

  /**
   * Search task descriptions.
   *
   * @param query SQLite FTS5 expression.
   * @returns Matching tasks in creation order.
   */
  public find(query: string): Task[] {
    return storage.find(this.#db, this.#cwd, query);
  }

  /**
   * Read retained history.
   *
   * @param options Optional exclusive revision cursor.
   * @returns Changes in revision order.
   */
  public changes(options?: ChangesOptions): TaskChange[] {
    return storage.changes(this.#db, this.#cwd, options);
  }

  /**
   * Follow changes until stopped or the connection closes.
   *
   * @param options Replay, polling and cancellation settings.
   * @returns A stream of changes for this list.
   */
  public watch(options?: WatchOptions): AsyncGenerator<TaskChange> {
    return watchScope(this.#db, this.#cwd, this.#closed, options);
  }

  /**
   * Read one task.
   *
   * @param id Base36 task ID.
   * @param options Optional version guard.
   * @returns The current task snapshot.
   */
  public get(id: string, options?: VersionOptions): Task {
    return storage.get(this.#db, this.#cwd, id, options);
  }

  /**
   * Create a task using the lowest available ID.
   *
   * @param description Task text.
   * @returns The new task.
   */
  public add(description: string): Task {
    return storage.add(this.#db, this.#cwd, description);
  }

  /**
   * Create tasks atomically.
   *
   * @param descriptions Task texts.
   * @returns New tasks in input order.
   */
  public addMany(descriptions: readonly string[]): Task[] {
    return storage.addMany(this.#db, this.#cwd, descriptions);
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
    const source = {cwd: this.#cwd, ref, options};
    return storage.edit(this.#db, source, description);
  }

  /**
   * Delete one task.
   *
   * @param ref Task ID or reviewed snapshot.
   * @param options Optional version guard.
   * @returns The task immediately before deletion.
   */
  public remove(ref: TaskRef, options?: VersionOptions): Task {
    return storage.remove(this.#db, this.#cwd, ref, options);
  }

  /**
   * Delete tasks atomically.
   *
   * @param refs Task IDs or reviewed snapshots.
   * @returns Deleted tasks in input order.
   */
  public removeMany(refs: readonly TaskRef[]): Task[] {
    return storage.removeMany(this.#db, this.#cwd, refs);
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
    const source = {cwd: this.#cwd, ref, options};
    return storage.move(this.#db, source, target.#cwd);
  }
}

/** Own a single connection shared by all scoped views and watchers. */
export class Tasks implements Disposable {
  public readonly current: TaskList;
  public readonly global: TaskList;
  public readonly all: TaskQuery;

  readonly #db: storage.DB;
  readonly #cwd: string;
  readonly #closed = new AbortController();

  private constructor(db: storage.DB, cwd: string) {
    this.#db = db;
    this.#cwd = cwd;
    this.current = this.#list(cwd);
    this.global = this.#list(null);
    const closed = this.#closed.signal;
    this.all = Object.freeze<TaskQuery>({
      count: () => storage.count(db, undefined),
      list: options => storage.list(db, undefined, options),
      snapshot: options => storage.snapshot(db, undefined, options),
      find: query => storage.find(db, undefined, query),
      changes: options => storage.changes(db, undefined, options),
      watch: options => watchScope(db, undefined, closed, options),
    });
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

  #list(cwd: string | null): TaskList {
    return createList(this.#db, cwd, this.#closed.signal);
  }
}
