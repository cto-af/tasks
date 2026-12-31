/** Base class for task and connection errors. */
export class TaskError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A snapshot or move destination belongs to a different scope. */
export class TaskScopeError extends TaskError {}

/** The owning Tasks instance has already been closed. */
export class TasksClosedError extends TaskError {
  public constructor() {
    super('Tasks connection is closed');
  }
}

/** No task occupies the requested ID in this scope. */
export class TaskNotFoundError extends TaskError {
  public readonly cwd: string | null;
  public readonly id: string;

  public constructor(cwd: string | null, id: string) {
    super(`No task ${id} in this list`);
    this.cwd = cwd;
    this.id = id;
  }
}

/** The reviewed version no longer identifies the current task. */
export class VersionConflictError extends TaskError {
  public readonly cwd: string | null;
  public readonly id: string;
  public readonly expected: string;

  /** Current version at this ID, or null if the slot is empty. */
  public readonly actual: string | null;

  public constructor(
    task: {cwd: string | null; id: string; version: string},
    actual: string | null,
    options: {message?: string} = {}
  ) {
    super(options.message ?? `Version conflict for task ${task.id}`);
    this.cwd = task.cwd;
    this.id = task.id;
    this.expected = task.version;
    this.actual = actual;
  }
}

/** The database uses a schema this library cannot open. */
export class UnsupportedSchemaError extends TaskError {
  public readonly actual: number;
  public readonly supported: number;

  public constructor(actual: number, supported: number) {
    super(`Unsupported task database schema version: ${actual}`);
    this.actual = actual;
    this.supported = supported;
  }
}

/** A consumer must rebuild its local state before resuming. */
export class ExpiredRevisionError extends TaskError {
  public readonly since: number;
  public readonly minimum: number;

  public constructor(since: number, minimum: number) {
    super(`Revision ${since} expired (minimum ${minimum}).`);
    this.since = since;
    this.minimum = minimum;
  }
}
