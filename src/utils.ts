import type {Task, TaskChange, TaskList, TaskQuery, Tasks} from './index.js';
import {InvalidArgumentError} from 'commander';
import type {Writable} from 'node:stream';
import {homedir} from 'node:os';
import path from 'node:path';
import {stat} from 'node:fs/promises';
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
 * Resolve the selected task list.
 *
 * @param tasks Open task database.
 * @param opts Scope flags.
 * @returns A mutable list for the selected scope.
 */
export async function scope(
  tasks: Tasks,
  opts: ScopeOptions
): Promise<TaskList> {
  if (opts.global) {
    return tasks.global;
  }
  return opts.directory ? tasks.directory(opts.directory) : tasks.current;
}

/**
 * Select a read-only view for list, search, count, replay and watch.
 *
 * @param tasks Open task database.
 * @param opts Scope flags.
 * @returns The selected list or all lists.
 */
export async function queryScope(
  tasks: Tasks,
  opts: ScopeOptions & {all?: boolean}
): Promise<TaskQuery> {
  return opts.all ? tasks.all : scope(tasks, opts);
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
 * Quote paths and metadata as Markdown code, including embedded backticks.
 *
 * @param text Literal content.
 * @returns An inline code span.
 */
export function markdownCode(text: string): string {
  let width = 1;
  for (const [ticks] of text.matchAll(/`+/gu)) {
    width = Math.max(width, ticks.length + 1);
  }
  const fence = '`'.repeat(width);
  const pad = fence.length > 1 ? ' ' : '';
  return fence + pad + text + pad + fence;
}

/**
 * Render a full task as one Markdown checklist item.
 *
 * @param task Task snapshot.
 * @param options Output settings.
 * @param options.all Include the scope.
 * @param options.removed Mark deleted tasks as checked.
 * @param options.zone Include the timestamp and author or actor in long mode.
 * @param change Event metadata for change streams.
 * @returns One line without its record terminator.
 */
export function markdownTask(
  task: Task,
  options: {all?: boolean; removed?: boolean; zone?: string | undefined},
  change?: TaskChange
): string {
  const done = options.removed || change?.action === 'rm';
  const fields = [done ? '- [x]' : '- [ ]', markdownCode(task.id)];
  if (change) {
    fields.push(`**${change.action}**`);
  }
  if (options.all) {
    fields.push(markdownCode(label(task.cwd)));
  }
  if (options.zone) {
    const author = change ? change.actor : task.author;
    fields.push(markdownCode(localTime(task.created, options.zone)), markdownCode(author ?? '-'));
  }
  const text = task.description
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\\`*_[\]~|]/gu, '\\$&')
    .replace(/\r\n?|\n/gu, '<br>');
  return [...fields, text].join(' ');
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
 * @returns Validated descriptions in input order.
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
    return description;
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

/**
 * Find the closest Git root, including worktrees with a .git file.
 *
 * @returns The root or the current directory outside Git.
 */
export async function gitRoot(): Promise<string> {
  const cwd = process.cwd();
  let dir = cwd;
  for (;;) {
    const marker = await stat(path.join(dir, '.git'), {throwIfNoEntry: false});
    if (marker?.isDirectory() || marker?.isFile()) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return cwd;
    }
    dir = parent;
  }
}

/**
 * Format a project-relative source link for the Tasks Sidebar.
 *
 * @param file Source filename.
 * @param line One-based source line.
 * @param directory Selected project folder.
 * @param base Directory for resolving relative filenames.
 * @returns A Markdown link when a file was specified.
 * @throws If the source options are invalid.
 */
export function sourceLink(
  file?: string,
  line?: string,
  directory = process.cwd(),
  base = directory
): string | undefined {
  if (file === undefined) {
    if (line !== undefined) {
      throw new Error('--line requires --file');
    }
    return undefined;
  }
  const number = line ?? '1';
  if (!/^[1-9]\d*$/u.test(number) || !Number.isSafeInteger(Number(number))) {
    throw new Error('--line must be a positive integer');
  }
  const relative = path.relative(directory, path.resolve(base, file));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
    throw new Error('--file must name a file inside the project');
  }
  const encoded = relative.split(path.sep)
    .map(part => encodeURIComponent(part).replaceAll('(', '%28')
      .replaceAll(')', '%29'))
    .join('/');
  return `[Source](${encoded}#L${number})`;
}
