import {type DB, assertOpen, checkOptions, clean, insert, nextId, taskFromRow, write} from './storage.js';
import type {Task, TaskRef, VersionOptions} from './index.js';
import {TaskNotFoundError, TaskScopeError, VersionConflictError} from './errors.js';
import {Query} from './query.js';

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

// Internal factory for Tasks and SQLite fixtures. Keep the constructor private.
export let createList: (
  db: DB,
  cwd: string | null,
  closed: AbortSignal
) => TaskList;

/** One directory or the global list, bound to a Tasks connection. */
export class TaskList extends Query {
  readonly #db: DB;
  readonly #cwd: string | null;

  static {
    createList = (db, cwd, closed): TaskList => new TaskList(db, cwd, closed);
  }

  private constructor(db: DB, cwd: string | null, closed: AbortSignal) {
    super(db, cwd, closed);
    this.#db = db;
    this.#cwd = cwd;
  }

  /** The directory for this list, or null for global tasks. */
  public get cwd(): string | null {
    return this.#cwd;
  }

  /**
   * Read one task.
   *
   * @param id Base36 task ID.
   * @param options Optional version guard.
   * @returns The current task snapshot.
   */
  public get(id: string, options: VersionOptions = {}): Task {
    checkOptions(options, ['ifVersion'], arguments.length > 2);
    assertOpen(this.#db);
    return this.#getByNumber(parseId(id), options);
  }

  /**
   * Create a task using the lowest available ID.
   *
   * @param description Task text.
   * @returns The new task.
   * @throws If extra arguments are supplied.
   */
  public add(description: string): Task {
    if (arguments.length > 1) {
      throw new TypeError('add does not accept options');
    }
    const text = clean(description);
    return write(this.#db, () => this.#insert(text));
  }

  /**
   * Create tasks atomically.
   *
   * @param descriptions Task texts.
   * @returns New tasks in input order.
   * @throws If extra arguments are supplied.
   */
  public addMany(descriptions: readonly string[]): Task[] {
    if (arguments.length > 1) {
      throw new TypeError('addMany does not accept options');
    }
    const texts = descriptions.map(clean);
    return write(this.#db, () => texts.map(text => this.#insert(text)));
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
    options: VersionOptions = {}
  ): Task {
    checkOptions(options, ['ifVersion'], arguments.length > 3);
    const text = clean(description);
    return write(this.#db, () => {
      const {id, task} = this.#resolveTarget(
        ref,
        options,
        'Task changed during editing'
      );
      this.#db.prepare('UPDATE tasks SET description = ? WHERE uuid = ?')
        .run(text, task.uuid);
      return this.#getByNumber(id);
    });
  }

  /**
   * Delete one task.
   *
   * @param ref Task ID or reviewed snapshot.
   * @param options Optional version guard.
   * @returns The task immediately before deletion.
   */
  public remove(ref: TaskRef, options: VersionOptions = {}): Task {
    checkOptions(options, ['ifVersion'], arguments.length > 2);
    return write(this.#db, () => {
      const {id, task} = this.#resolveTarget(ref, options);
      this.#db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?')
        .run(this.#cwd, id);
      return task;
    });
  }

  /**
   * Delete tasks atomically.
   *
   * @param refs Task IDs or reviewed snapshots.
   * @returns Deleted tasks in input order.
   * @throws If extra arguments are supplied.
   */
  public removeMany(refs: readonly TaskRef[]): Task[] {
    if (arguments.length > 1) {
      throw new TypeError('removeMany does not accept options');
    }
    return write(this.#db, () => {
      const statement = this.#db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
      return refs.map(ref => {
        const {id, task} = this.#resolveTarget(ref);
        statement.run(this.#cwd, id);
        return task;
      });
    });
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
  public move(
    ref: TaskRef,
    target: TaskList,
    options: VersionOptions = {}
  ): Task {
    checkOptions(options, ['ifVersion'], arguments.length > 3);
    if (!(#db in target) || target.#db !== this.#db) {
      throw new TaskScopeError('Destination belongs to a different Tasks instance');
    }
    const db = this.#db;
    return write(db, () => {
      const {task} = this.#resolveTarget(ref, options, 'Task changed before move');
      if (this.#cwd === target.#cwd) {
        return task;
      }
      const next = nextId(db, target.#cwd);
      db.prepare('UPDATE tasks SET cwd = ?, id = ? WHERE uuid = ?')
        .run(target.#cwd, next, task.uuid);
      return target.#getByNumber(next);
    });
  }

  #insert(text: string): Task {
    return this.#getByNumber(insert(this.#db, this.#cwd, text));
  }

  #getByNumber(id: number, options: VersionOptions = {}): Task {
    const db = this.#db;
    const cwd = this.#cwd;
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

  // Resolve inside the write transaction, including for no-op mutations.
  #resolveTarget(
    ref: TaskRef,
    options: VersionOptions = {},
    message?: string
  ): {id: number; task: Task} {
    const db = this.#db;
    const cwd = this.#cwd;
    if (typeof ref !== 'object' || !ref) {
      const id = parseId(ref);
      return {id, task: this.#getByNumber(id, options)};
    }
    if (ref.cwd !== cwd) {
      throw new TaskScopeError('Task belongs to a different list');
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
}
