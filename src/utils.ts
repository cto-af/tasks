import {realpath, stat} from 'node:fs/promises';
import {InvalidArgumentError} from 'commander';
import type {Writable} from 'node:stream';
import {homedir} from 'node:os';
import path from 'node:path';
import {styleText} from 'node:util';

export type Output = Writable & {isTTY?: boolean; columns?: number};

export interface ScopeOptions {
  global?: boolean;
  directory?: string;
}

/**
 * Check whether Node will style text on this terminal.
 *
 * @param stream Output destination.
 * @returns Whether colors are enabled.
 */
export function hasColors(stream: Output): boolean {
  return Boolean(stream.isTTY && styleText('bold', 't', {stream}) !== 't');
}

/**
 * Resolve a directory to its canonical path.
 *
 * @param dir Requested path.
 * @returns Absolute directory path.
 * @throws If the path is missing or is not a directory.
 */
export async function directory(dir: string): Promise<string> {
  if (!(await stat(dir)).isDirectory()) {
    throw new Error(`Expected a directory: ${dir}`);
  }
  return realpath(dir);
}

/**
 * Resolve the selected task list.
 *
 * @param opts Scope flags.
 * @returns Directory path or null for the global list.
 */
export async function scope(opts: ScopeOptions): Promise<string | null> {
  if (opts.global) {
    return null;
  }
  return opts.directory ? directory(opts.directory) : process.cwd();
}

/**
 * Parse a base36 task ID.
 *
 * @param value Command-line argument.
 * @returns Numeric ID.
 * @throws If the ID is invalid or exceeds the safe integer range.
 */
export function parseId(value: string): number {
  const id = Number.parseInt(value, 36);
  if (!/^[a-z0-9]+$/iu.test(value) || !Number.isSafeInteger(id)) {
    throw new Error(`Invalid task ID: ${value}`);
  }
  return id;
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
    throw new Error('Empty task description');
  }
  let end = text.length;
  while (end && /[\r\n]/u.test(text.charAt(end - 1))) {
    end--;
  }
  return text.slice(0, end);
}

/**
 * Format a scope for terminal output.
 *
 * @param cwd Directory path or null for global tasks.
 * @returns Scope label with the home directory abbreviated.
 */
export function label(cwd: string | null): string {
  const home = homedir();
  if (!cwd) {
    return '[global]';
  }
  return cwd === home || cwd.startsWith(home + path.sep) ? `~${cwd.slice(home.length)}` : cwd;
}

/**
 * Format a UTC timestamp with the local offset at that instant.
 *
 * @param created Stored creation timestamp.
 * @param zone Time zone identifier.
 * @returns ISO 8601 timestamp with second precision.
 */
export function localTime(created: string, zone: string): string {
  return Temporal.Instant.from(created)
    .toZonedDateTimeISO(zone)
    .toString({timeZoneName: 'never', fractionalSecondDigits: 0});
}

/**
 * Parse a duration within Node's timer range.
 *
 * @param value Command-line argument in milliseconds.
 * @param min Smallest allowed duration.
 * @returns Duration in milliseconds.
 * @throws If the argument is invalid or out of range.
 */
export function milliseconds(value: string, min: number): number {
  const ms = Number(value);
  if (!/^\d+$/u.test(value) || ms < min || ms > 2147483647) {
    throw new InvalidArgumentError(`Expected ${min} to 2147483647 milliseconds.`);
  }
  return ms;
}

/**
 * Parse a decimal change log cursor.
 *
 * @param value Command line argument.
 * @returns A nonnegative safe integer.
 * @throws If the revision is invalid.
 */
export function parseRevision(value: string): number {
  const rev = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(rev)) {
    throw new InvalidArgumentError('Expected a nonnegative integer revision.');
  }
  return rev;
}

/**
 * Validate a complete batch before opening a write transaction.
 *
 * @param text JSON array of descriptions or single-field task objects.
 * @returns Clean descriptions in input order.
 * @throws If any entry is invalid.
 */
export function parseBatch(text: string): string[] {
  const items: unknown = JSON.parse(text);
  if (!Array.isArray(items)) {
    throw new Error('Expected a JSON array for --batch');
  }
  return items.map((item: unknown, index) => {
    const description = item && typeof item === 'object' &&
      'description' in item && Object.keys(item).length === 1 ?
      item.description :
      item;
    if (typeof description !== 'string' || !description.trim()) {
      throw new Error(`Expected a nonblank description at batch item ${index + 1}`);
    }
    return clean(description);
  });
}

/**
 * Load Unicode wrapping only for terminal lists and reuse common indents.
 *
 * @param width Terminal width in display cells.
 * @returns A formatter for a task following an already printed prefix.
 */
export async function listWrapper(width: number): Promise<
  (prefix: string, description: string) => string
> {
  const {LineWrap} = await import('@cto.af/linewrap');
  const {StringWidth} = await import('@cto.af/string-width');
  const cells = new StringWidth();
  const wrappers = new Map<number, InstanceType<typeof LineWrap>>();
  return (prefix, description) => {
    const indent = cells.width(prefix);
    if (width - indent < 2 || cells.width(description) <= width - indent) {
      return description;
    }
    let wrapper = wrappers.get(indent);
    if (!wrapper) {
      wrapper = new LineWrap({
        width,
        indent,
        indentFirst: false,
        overflow: LineWrap.OVERFLOW_ANYWHERE,
        hyphen: '',
      });
      wrappers.set(indent, wrapper);
    }
    return wrapper.wrap(description);
  };
}
