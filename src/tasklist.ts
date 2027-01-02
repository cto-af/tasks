import {Query, connectionFor} from './query.js';
import type {Task, TaskRef} from './task.js';
import {TaskNotFoundError, TaskScopeError, VersionConflictError} from './errors.js';
import {assertOpen, checkOptions, clean, insert, nextId, taskFromRow, write} from './storage.js';

export interface VersionOptions {
  /** Require this version before reading or mutating a task. */
  ifVersion?: string;
}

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

/** One directory or the global list, bound to a Tasks connection. */
export class TaskList extends Query<string | null> {
  /**
   * Read one task.
   *
   * @param id Base36 task ID.
   * @param options Optional version guard.
   * @returns The current task snapshot.
   */
  public get(id: string, options: VersionOptions = {}): Task {
    checkOptions(options, ['ifVersion'], arguments.length > 2);
    assertOpen(connectionFor(this).db);
    return this.#getByNumber(parseId(id), options);
  }

  /**
   * Look up a task when an empty ID slot is expected.
   *
   * @param id Base36 task ID.
   * @param options Optional version guard.
   * @returns The current task snapshot or undefined if the ID is unused.
   */
  public tryGet(id: string, options: VersionOptions = {}): Task | undefined {
    checkOptions(options, ['ifVersion'], arguments.length > 2);
    assertOpen(connectionFor(this).db);
    return this.#lookup(parseId(id), options);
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
    const {db} = connectionFor(this);
    return write(db, () => this.#insert(text));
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
    const {db} = connectionFor(this);
    return write(db, () => texts.map(text => this.#insert(text)));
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
    const {db} = connectionFor(this);
    return write(db, () => {
      const {id, task} = this.#resolveTarget(
        ref,
        options,
        'Task changed during editing'
      );
      db.prepare('UPDATE tasks SET description = ? WHERE uuid = ?')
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
    const {db} = connectionFor(this);
    return write(db, () => {
      const {id, task} = this.#resolveTarget(ref, options);
      db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?')
        .run(this.cwd, id);
      return task;
    });
  }

  /**
   * Restore a removed task from its latest retained change, with a fresh
   * version. Keep the original ID if free, otherwise allocate the lowest
   * available ID. The original author and creation time are preserved.
   *
   * @param ref Snapshot returned by remove or removeMany.
   * @returns The restored task.
   * @throws If the removal was pruned or superseded, or the list differs.
   */
  public restore(ref: Exclude<TaskRef, string>): Task {
    checkOptions({}, [], arguments.length > 1);
    const {db} = connectionFor(this);
    const {cwd} = this;
    if (ref.cwd !== cwd) {
      throw new TaskScopeError('Task belongs to a different list');
    }
    const original = parseId(ref.id);
    return write(db, () => {
      const existing = this.#lookup(original, {});
      const id = existing ? nextId(db, cwd) : original;
      const result = db.prepare(`INSERT INTO tasks
          (id, cwd, created, description, uuid, author)
        SELECT ?, cwd, created, description, uuid, author
        FROM task_changes
        WHERE revision = (
          SELECT revision FROM task_changes WHERE uuid = ?
          ORDER BY revision DESC LIMIT 1
        ) AND action = 'rm' AND cwd IS ? AND id = ? AND version = ?`)
        .run(id, ref.uuid, cwd, original, ref.version);
      if (!result.changes) {
        throw new VersionConflictError(ref, existing?.version ?? null, {
          message: 'Task removal was superseded or pruned',
        });
      }
      return this.#getByNumber(id);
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
    const {db} = connectionFor(this);
    return write(db, () => {
      const statement = db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
      return refs.map(ref => {
        const {id, task} = this.#resolveTarget(ref);
        statement.run(this.cwd, id);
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
    const {db} = connectionFor(this);
    if (!(target instanceof TaskList) || connectionFor(target).db !== db) {
      throw new TaskScopeError('Destination belongs to a different Tasks instance');
    }
    return write(db, () => {
      const {task} = this.#resolveTarget(ref, options, 'Task changed before move');
      if (this.cwd === target.cwd) {
        return task;
      }
      const next = nextId(db, target.cwd);
      db.prepare('UPDATE tasks SET cwd = ?, id = ? WHERE uuid = ?')
        .run(target.cwd, next, task.uuid);
      return target.#getByNumber(next);
    });
  }

  #insert(text: string): Task {
    return this.#getByNumber(insert(connectionFor(this).db, this.cwd, text));
  }

  #getByNumber(id: number, options: VersionOptions = {}): Task {
    const task = this.#lookup(id, options);
    if (!task) {
      throw new TaskNotFoundError(this.cwd, id.toString(36));
    }
    return task;
  }

  #lookup(id: number, options: VersionOptions): Task | undefined {
    const {db} = connectionFor(this);
    const {cwd} = this;
    const {ifVersion: expected} = options;
    const task = db.prepare('SELECT * FROM tasks WHERE cwd IS ? AND id = ?').get(cwd, id);
    if (!task) {
      return undefined;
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
    const {db} = connectionFor(this);
    const {cwd} = this;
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
