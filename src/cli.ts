#!/usr/bin/env node
import {Command, Option} from 'commander';
import type {Readable, Writable} from 'node:stream';
import {type Task, count, databasePath, get, insert, list, openTasks, write} from './index.js';
import {readFile, realpath, stat} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {edit} from './editor.js';
import {homedir} from 'node:os';
import {once} from 'node:events';
import path from 'node:path';
import {text as readText} from 'node:stream/consumers';
import {styleText} from 'node:util';

type Output = Writable & {isTTY?: boolean; columns?: number};

export interface ProgramOptions {
  /** Cancel a running watch command. */
  signal?: AbortSignal;

  stdin?: Readable;
  stdout?: Output;
  stderr?: Output;

  /** Called after watch captures the initial task list. */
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

  function hasColors(stream: Output): boolean {
    return Boolean(stream.isTTY && styleText('bold', 't', {stream}) !== 't');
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
    .addOption(new Option('-g, --global', 'use the global list').conflicts('directory'))
    .option('-C, --directory <path>', 'select another directory')
    .option('-q, --quiet', 'suppress confirmation output')
    .option('-j, --json', 'print JSON')
    .addOption(new Option('-a, --all', 'all lists (list, find, count, watch)')
      .conflicts(['global', 'directory']))
    .option('-l, --long', 'include timestamps (list, find, watch)')
    .option('-0, --null', 'terminate watch records with a NUL byte')
    .configureHelp({showGlobalOptions: true, sortOptions: true})
    .hook('preAction', (_, cmd) => {
      const {all, long, null: nul} = cmd.optsWithGlobals();
      if (nul && cmd.name() !== 'watch') {
        cmd.error('--null requires watch');
      }
      if (all && !['list', 'find', 'count', 'watch'].includes(cmd.name())) {
        cmd.error('--all requires list, find, count or watch');
      }
      if (long && !['list', 'find', 'watch'].includes(cmd.name())) {
        cmd.error('--long requires list, find or watch');
      }
    });

  async function directory(dir: string): Promise<string> {
    if (!(await stat(dir)).isDirectory()) {
      throw new Error(`Expected a directory: ${dir}`);
    }
    return realpath(dir);
  }

  async function scope(opts: View): Promise<string | null> {
    if (opts.global) {
      return null;
    }
    return opts.directory ? directory(opts.directory) : process.cwd();
  }

  function parseId(value: string): number {
    const id = Number.parseInt(value, 36);
    if (!/^[a-z0-9]+$/iu.test(value) || !Number.isSafeInteger(id)) {
      throw new Error(`Invalid task ID: ${value}`);
    }
    return id;
  }

  function clean(text: string): string {
    if (!text.trim()) {
      throw new Error('Empty task description');
    }
    let end = text.length;
    while (end && /[\r\n]/u.test(text.charAt(end - 1))) {
      end--;
    }
    return text.slice(0, end);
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

  function confirm({quiet, json}: View, id: number): void {
    if (!quiet) {
      const value = id.toString(36);
      printLine(json ? JSON.stringify(value) : formatId(value));
    }
  }

  function label(cwd: string | null): string {
    const home = homedir();
    if (!cwd) {
      return '[global]';
    }
    return cwd === home || cwd.startsWith(home + path.sep) ? `~${cwd.slice(home.length)}` : cwd;
  }

  interface View {
    all?: boolean;
    long?: boolean;
    ids?: boolean;
    null?: boolean;
    json?: boolean;
    quiet?: boolean;
    global?: boolean;
    directory?: string;
  }

  function localTime(created: string, zone: string): string {
    return Temporal.Instant.from(created)
      .toZonedDateTimeISO(zone)
      .toString({timeZoneName: 'never', fractionalSecondDigits: 0});
  }

  function display(tasks: Task[], opts: View, single = false): void {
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
    for (const {id, cwd, created, description} of tasks) {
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
        fields.push(style('dim', localTime(created, zone)), description);
      } else {
        fields.push(description.replace(/[\r\n].*$/su, ' …'));
      }
      printLine(fields.join('  '));
    }
  }

  async function query(opts: View, search?: string): Promise<void> {
    using db = await openTasks();
    const cwd = opts.all ? undefined : await scope(opts);
    display(list(db, cwd, search), opts);
  }

  type Action = 'ad' | 'rm' | 'ed';

  function watchRecord(action: Action, task: Task, opts: View): string {
    const id = task.id.toString(36);
    const end = opts.null ? '\0' : '\n';
    if (opts.json) {
      const created = localTime(task.created, Temporal.Now.timeZoneId());
      return JSON.stringify({...task, id, action, created}) + end;
    }
    const fields = [formatId(id, opts.null), action];
    if (opts.long) {
      const created = localTime(task.created, Temporal.Now.timeZoneId());
      fields.push(opts.null ? created : style('dim', created));
    }
    fields.push(task.description);
    return fields.join('  ') + end;
  }

  program.command('watch').description('Print task additions, edits and removals')
    .action(async (_, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      const cwd = opts.all ? undefined : await scope(opts);
      using db = await openTasks();
      const version = db.prepare('PRAGMA data_version');
      // An edit retains the creation time. Deleted IDs can be reused.
      function snapshot(): Map<string, Task> {
        const tasks = new Map<string, Task>();
        for (const task of list(db, cwd)) {
          const {cwd: dir, id, created} = task;
          tasks.set(JSON.stringify([dir, id, created]), task);
        }
        return tasks;
      }

      const {signal} = options;
      async function emit(action: Action, task: Task): Promise<void> {
        if (!stdout.write(watchRecord(action, task, opts))) {
          await once(stdout, 'drain', {signal});
        }
      }

      let previous = version.get()?.data_version;
      let seen = snapshot();
      options.onWatchReady?.();
      try {
        while (!signal?.aborted && !stdout.destroyed) {
          await delay(500, undefined, {signal});
          const current = version.get()?.data_version;
          if (current === previous) {
            continue;
          }
          previous = current;
          const next = snapshot();
          // Report a removal before any new task reusing the same ID.
          for (const [key, old] of seen) {
            const task = next.get(key);
            if (!task) {
              await emit('rm', old);
            } else if (old.description !== task.description) {
              await emit('ed', task);
            }
          }
          for (const [key, task] of next) {
            if (!seen.has(key)) {
              await emit('ad', task);
            }
          }
          seen = next;
        }
      } catch (error) {
        if (!(signal?.aborted && error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
      }
    });

  program.command('which').description('Print the SQLite database path')
    .action((_, cmd: Command) => {
      const file = databasePath();
      printLine(cmd.optsWithGlobals().json ? JSON.stringify(file) : file);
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

  program.command('list', {isDefault: true}).alias('ls')
    .description('List oldest first')
    .option('--ids', 'print IDs only')
    .action((_, cmd: Command) => query(cmd.optsWithGlobals()));

  program.command('find <query>')
    .description('Search descriptions with SQLite FTS5')
    .action(async (text: string, _, cmd: Command) => {
      await query(cmd.optsWithGlobals(), text);
    });

  program.command('count').description('Count tasks')
    .action(async (_, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      using db = await openTasks();
      const cwd = opts.all ? undefined : await scope(opts);
      printLine(String(count(db, cwd)));
    });

  program.command('show <id>').description('Show a full task')
    .action(async (value: string, _, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      using db = await openTasks();
      const task = get(db, await scope(opts), parseId(value));
      display([task], {...opts, all: true, long: true}, true);
    });

  async function add(opts: View, text: string): Promise<void> {
    const description = clean(text);
    const cwd = await scope(opts);
    using db = await openTasks();
    confirm(opts, write(db, () => insert(db, cwd, description)));
  }

  program.command('add [description]').description('Add a task from an argument or stdin')
    .action(async (text: string | undefined, _, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      await add(opts, text ?? await readText(stdin));
    });

  program.command('del <ids...>')
    .alias('done')
    .alias('rm')
    .description('Remove tasks permanently')
    .action(async (values: string[], _, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      using db = await openTasks();
      const cwd = await scope(opts);
      write(db, () => {
        const remove = db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
        for (const id of values.map(parseId)) {
          if (!remove.run(cwd, id).changes) {
            throw new Error(`No task ${id.toString(36)} in this list`);
          }
        }
      });
    });

  program.command('edit [id] [description]')
    .description('Edit a task or open $EDITOR to create one without an ID')
    .action(async (
      value: string | undefined,
      text: string | undefined,
      _,
      cmd: Command
    ) => {
      const opts = cmd.optsWithGlobals<View>();
      const streams = {stdin, stdout, stderr};
      if (value === undefined) {
        await add(opts, await edit('', streams));
        return;
      }
      using db = await openTasks();
      const cwd = await scope(opts);
      const id = parseId(value);
      const task = get(db, cwd, id);
      const description = clean(text ?? await edit(task.description, streams));
      const result = db.prepare(`UPDATE tasks SET description = ?
        WHERE cwd IS ? AND id = ? AND created = ? AND description = ?`)
        .run(description, cwd, id, task.created, task.description);
      if (!result.changes) {
        throw new Error('Task changed during editing');
      }
    });

  program.command('mv <id> <dir>').description('Move to another directory and print the new ID')
    .action(async (value: string, dir: string, _, cmd: Command) => {
      const opts = cmd.optsWithGlobals<View>();
      using db = await openTasks();
      const cwd = await scope(opts);
      const target = await directory(dir);
      const id = parseId(value);
      confirm(opts, write(db, () => {
        const task = get(db, cwd, id);
        if (cwd === target) {
          return id;
        }
        const next = insert(db, target, task.description, task.created);
        db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?').run(cwd, id);
        return next;
      }));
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
