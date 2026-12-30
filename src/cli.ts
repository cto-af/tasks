#!/usr/bin/env node
import {Command, Option} from 'commander';
import {
  type Output,
  type ScopeOptions,
  clean,
  directory,
  hasColors,
  label,
  listWrapper,
  localTime,
  milliseconds,
  parseBatch,
  parseId,
  parseRevision,
  scope,
} from './utils.js';
import {type Task, type TaskChange, changes, count, databasePath, get, insert, list, move, openTasks, prune, revision, watch, write} from './index.js';
import type {Readable} from 'node:stream';
import {edit} from './editor.js';
import {once} from 'node:events';
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {text as readText} from 'node:stream/consumers';
import {styleText} from 'node:util';

export interface ProgramOptions {
  /** Cancel a running watch command. */
  signal?: AbortSignal;

  stdin?: Readable;
  stdout?: Output;
  stderr?: Output;

  /** Called after watch captures the initial revision. */
  onWatchReady?(): void;
}

/**
 * Build the task CLI without parsing arguments.
 *
 * @param options Streams default to the corresponding process streams.
 * @returns A fresh Commander program.
 */
export function createProgram(options: ProgramOptions = {}): Command {
  const {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
  } = options;

  function printLine(line: string): void {
    stdout.write(`${line}\n`);
  }

  const program = new Command().name('t')
    .configureOutput({
      writeOut: str => stdout.write(str),
      writeErr: str => stderr.write(str),
      getOutHelpWidth: () => stdout.columns ?? 80,
      getErrHelpWidth: () => stderr.columns ?? 80,
      getOutHasColors: () => hasColors(stdout),
      getErrHasColors: () => hasColors(stderr),
    })
    .description('Manage directory and global task lists')
    .configureHelp({sortOptions: true, sortSubcommands: true});

  const allOption = new Option('-a, --all', 'include all lists')
    .conflicts(['global', 'directory']);
  const longOption = new Option('-l, --long', 'include timestamps, authors and full text');
  const jsonOption = new Option('-j, --json', 'print JSON');
  const versionOption = new Option('--if-version <version>', 'require the version from task JSON');
  const authorOption = new Option('--author <name>', 'identify the writer (default T_AUTHOR or USER)');
  const quietOption = new Option('-q, --quiet', 'suppress the allocated ID');

  function taskCommand(name: string): Command {
    return program.command(name, {isDefault: name === 'list'})
      .addOption(new Option('-g, --global', 'use the global list')
        .conflicts('directory'))
      .option('-C, --directory <path>', 'select another directory');
  }

  function style(
    format: Parameters<typeof styleText>[0],
    text: string
  ): string {
    return stdout.isTTY ? styleText(format, text, {stream: stdout}) : text;
  }

  function formatId(value: string, plain = false): string {
    const padded = value.padStart(2);
    return plain ? padded : style('cyan', padded);
  }

  interface View extends ScopeOptions {
    all?: boolean;
    long?: boolean;
    ids?: boolean;
    null?: boolean;
    json?: boolean;
    quiet?: boolean;
    ifVersion?: string;
    author?: string;
    batch?: boolean;
  }

  function display(
    tasks: Task[],
    opts: View,
    single = false,
    wrap?: (prefix: string, description: string) => string
  ): void {
    let zone: string | undefined;
    if (opts.json) {
      const jsonZone = Temporal.Now.timeZoneId();
      const rows = tasks.map(task => ({
        ...task,
        id: task.id.toString(36),
        created: localTime(task.created, jsonZone),
      }));
      printLine(JSON.stringify(single ? rows[0] : rows));
      return;
    }
    for (const {id, cwd, created, author, description} of tasks) {
      const value = id.toString(36);
      if (opts.ids) {
        printLine(value);
        continue;
      }
      const fields = [formatId(value)];
      if (opts.all) {
        fields.push(style(cwd === null ? 'magenta' : 'green', label(cwd)));
      }
      if (opts.long) {
        zone ??= Temporal.Now.timeZoneId();
        fields.push(style('dim', localTime(created, zone)), author ?? '-');
      }
      const prefix = `${fields.join('  ')}  `;
      const multiline = /[\r\n]/u.test(description);
      let text = description;
      if (multiline && !opts.long) {
        text = description.replace(/[\r\n].*$/su, ' …');
      } else if (!multiline && wrap) {
        text = wrap(prefix, description);
      }
      printLine(prefix + text);
    }
  }

  async function query(opts: View, search?: string): Promise<void> {
    using db = await openTasks();
    const cwd = opts.all ? undefined : await scope(opts);
    const wrap = search === undefined && !opts.json && !opts.ids &&
      stdout.isTTY && stdout.columns ?
      await listWrapper(stdout.columns) :
      undefined;
    display(list(db, cwd, search), opts, false, wrap);
  }

  function changeRecord(change: TaskChange, opts: View): string {
    const {action, task} = change;
    const id = task.id.toString(36);
    const end = opts.null ? '\0' : '\n';
    if (opts.json) {
      const zone = Temporal.Now.timeZoneId();
      const created = localTime(task.created, zone);
      const changed = localTime(change.changed, zone);
      return JSON.stringify({
        ...task,
        id,
        action,
        actor: change.actor,
        created,
        changed,
        revision: change.revision,
      }) + end;
    }
    const fields = [formatId(id, opts.null), action];
    if (opts.long) {
      const created = localTime(task.created, Temporal.Now.timeZoneId());
      fields.push(opts.null ? created : style('dim', created), change.actor ?? '-');
    }
    fields.push(task.description);
    return fields.join('  ') + end;
  }

  function changeCommand(name: string): Command {
    return taskCommand(name)
      .addOption(allOption)
      .option('-l, --long', 'include timestamps, actors and full text')
      .addOption(jsonOption)
      .option('-0, --null', 'terminate records with a NUL byte')
      .option('--since <revision>', 'start after this revision', parseRevision);
  }

  changeCommand('changes')
    .description('Print retained changes after an optional revision')
    .action(async (opts: View & {since?: number}) => {
      const cwd = opts.all ? undefined : await scope(opts);
      using db = await openTasks();
      for (const change of changes(db, cwd, opts.since)) {
        if (!stdout.write(changeRecord(change, opts))) {
          await once(stdout, 'drain');
        }
      }
    });

  changeCommand('watch')
    .description('Print task additions, edits and removals')
    .addOption(new Option('--initial', 'print current tasks first').conflicts('since'))
    .option('--poll <ms>', 'check for changes every N milliseconds', value => milliseconds(value, 1), 500)
    .option('--timeout <ms>', 'stop watching after this many milliseconds', value => milliseconds(value, 0))
    .action(async (opts: View & {
      poll: number;
      timeout?: number;
      initial?: boolean;
      since?: number;
    }) => {
      const cwd = opts.all ? undefined : await scope(opts);
      if (stdout.destroyed) {
        return;
      }
      const closed = new AbortController();
      const signals = [closed.signal];
      if (options.signal) {
        signals.push(options.signal);
      }
      if (opts.timeout !== undefined) {
        signals.push(AbortSignal.timeout(opts.timeout));
      }
      const signal = AbortSignal.any(signals);
      const stop = (): void => closed.abort();
      stdout.once('close', stop);
      try {
        const stream = watch(cwd, {
          ...opts,
          signal,
          onReady: () => options.onWatchReady?.(),
        });
        for await (const change of stream) {
          if (!stdout.write(changeRecord(change, opts))) {
            await once(stdout, 'drain', {signal});
          }
        }
      } catch (error) {
        if (!(signal.aborted && error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
      } finally {
        stdout.off('close', stop);
      }
    });

  program.command('prune')
    .description('Remove old change history across all lists and print the count')
    .option('--days <days>', 'days to retain (0 clears all history)', '30')
    .option('--dry-run', 'count eligible changes without removing them')
    .action(async (opts: {days: string; dryRun?: boolean}) => {
      using db = await openTasks();
      const days = /^\d+$/u.test(opts.days) ? Number(opts.days) : NaN;
      printLine(String(prune(db, days, opts.dryRun)));
    });

  program.command('revision')
    .description('Print the latest database-wide change number')
    .action(async () => {
      using db = await openTasks();
      printLine(String(revision(db)));
    });

  program.command('which')
    .description('Print the SQLite database path')
    .addOption(jsonOption)
    .action((opts: View) => {
      const file = databasePath();
      printLine(opts.json ? JSON.stringify(file) : file);
    });

  program.command('completions')
    .description('Print the completion script for $SHELL (bash, zsh, fish)')
    .action(async () => {
      const shell = path.basename(process.env.SHELL ?? '');
      if (!['bash', 'zsh', 'fish'].includes(shell)) {
        program.error(`Unsupported shell: ${shell || 'SHELL is unset'}. Expected bash, zsh or fish.`);
      }
      const file = new URL(`../completions/t.${shell}`, import.meta.url);
      stdout.write(await readFile(file));
    });

  taskCommand('list').alias('ls')
    .description('List oldest first')
    .option('--ids', 'print IDs only')
    .addOption(allOption)
    .addOption(longOption)
    .addOption(jsonOption)
    .action((opts: View) => query(opts));

  taskCommand('find <query>')
    .description('Search descriptions with SQLite FTS5')
    .addOption(allOption)
    .addOption(longOption)
    .addOption(jsonOption)
    .action(async (text: string, opts: View) => {
      await query(opts, text);
    });

  taskCommand('count').description('Count tasks')
    .addOption(allOption)
    .action(async (opts: View) => {
      using db = await openTasks();
      const cwd = opts.all ? undefined : await scope(opts);
      printLine(String(count(db, cwd)));
    });

  taskCommand('show <id>').description('Show a full task')
    .addOption(jsonOption)
    .action(async (value: string, opts: View) => {
      using db = await openTasks();
      const task = get(db, await scope(opts), parseId(value));
      display([task], {...opts, all: true, long: true}, true);
    });

  function confirm(opts: View, tasks: Task[], printId = false): void {
    if (opts.quiet) {
      return;
    }
    if (opts.json) {
      display(tasks, opts, !opts.batch && tasks.length === 1);
    } else if (printId) {
      for (const task of tasks) {
        printLine(formatId(task.id.toString(36)));
      }
    }
  }

  async function add(opts: View, text: string): Promise<void> {
    const descriptions = opts.batch ? parseBatch(text) : [clean(text)];
    const cwd = await scope(opts);
    using db = await openTasks(undefined, opts.author);
    const tasks = write(db, () => descriptions.map(description => {
      const id = insert(db, cwd, description);
      return get(db, cwd, id);
    }));
    confirm(opts, tasks, true);
  }

  taskCommand('add [description]').description('Add a task from an argument or stdin')
    .option('--batch', 'add a JSON array of tasks atomically')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .action(async (text: string | undefined, opts: View) => {
      await add(opts, text ?? await readText(stdin));
    });

  taskCommand('del <ids...>')
    .alias('done')
    .alias('rm')
    .description('Remove tasks')
    .addOption(authorOption)
    .addOption(jsonOption)
    .addOption(versionOption)
    .action(async (values: string[], opts: View) => {
      using db = await openTasks(undefined, opts.author);
      const cwd = await scope(opts);
      if (opts.ifVersion !== undefined && values.length !== 1) {
        throw new Error('--if-version requires exactly one task ID');
      }
      const removed = write(db, () => {
        const remove = db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
        return values.map(parseId).map(id => {
          const task = get(db, cwd, id, opts.ifVersion);
          remove.run(cwd, id);
          return task;
        });
      });
      confirm(opts, removed);
    });

  taskCommand('edit [id] [description]')
    .description('Edit a task or open $EDITOR to create one without an ID')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .addOption(versionOption)
    .action(async (
      value: string | undefined,
      text: string | undefined,
      opts: View
    ) => {
      const streams = {stdin, stdout, stderr};
      if (value === undefined) {
        if (opts.ifVersion !== undefined) {
          throw new Error('--if-version requires a task ID');
        }
        await add(opts, await edit('', streams));
        return;
      }
      using db = await openTasks(undefined, opts.author);
      const cwd = await scope(opts);
      const id = parseId(value);
      const task = get(db, cwd, id, opts.ifVersion);
      const description = clean(text ?? await edit(task.description, streams));
      const updated = write(db, () => {
        const result = db.prepare(`UPDATE tasks SET description = ?
          WHERE uuid = ? AND version = ?`)
          .run(description, task.uuid, task.version);
        if (!result.changes) {
          throw new Error('Task changed during editing');
        }
        return get(db, cwd, id);
      });
      confirm(opts, [updated]);
    });

  taskCommand('mv <id> <dir>').description('Move to another directory and print the new ID')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .addOption(versionOption)
    .action(async (value: string, dir: string, opts: View) => {
      using db = await openTasks(undefined, opts.author);
      const cwd = await scope(opts);
      const target = await directory(dir);
      const id = parseId(value);
      const next = write(db, () => {
        const task = get(db, cwd, id, opts.ifVersion);
        return get(db, target, move(db, task, target));
      });
      confirm(opts, [next], true);
    });

  return program;
}

if (import.meta.main) {
  const program = createProgram();
  try {
    await program.parseAsync();
  } catch (error) {
    program.error(error instanceof Error ? error.message : String(error));
  }
}
