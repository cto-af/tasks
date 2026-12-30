#!/usr/bin/env node
import {Command, Option} from 'commander';
import {
  type Output,
  type ScopeOptions,
  clean,
  directory,
  hasColors,
  label,
  localTime,
  milliseconds,
  parseId,
  scope,
  snapshot,
} from './utils.js';
import {type Task, count, databasePath, get, insert, list, openTasks, write} from './index.js';
import type {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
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
    .configureHelp({sortOptions: true});

  const allOption = new Option('-a, --all', 'include all lists')
    .conflicts(['global', 'directory']);
  const longOption = new Option('-l, --long', 'include timestamps and full text');
  const jsonOption = new Option('-j, --json', 'print JSON');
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

  function confirm({quiet, json}: View, id: number): void {
    if (!quiet) {
      const value = id.toString(36);
      printLine(json ? JSON.stringify(value) : formatId(value));
    }
  }

  interface View extends ScopeOptions {
    all?: boolean;
    long?: boolean;
    ids?: boolean;
    null?: boolean;
    json?: boolean;
    quiet?: boolean;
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

  taskCommand('watch')
    .description('Print task additions, edits and removals')
    .addOption(allOption)
    .addOption(longOption)
    .addOption(jsonOption)
    .option('-0, --null', 'terminate records with a NUL byte')
    .option('--poll <ms>', 'check for changes every N milliseconds', value => milliseconds(value, 1), 500)
    .option('--timeout <ms>', 'stop watching after this many milliseconds', value => milliseconds(value, 0))
    .action(async (opts: View & {poll: number; timeout?: number}) => {
      const cwd = opts.all ? undefined : await scope(opts);
      using db = await openTasks();
      const version = db.prepare('PRAGMA data_version');
      let {signal} = options;
      if (opts.timeout !== undefined) {
        const timeout = AbortSignal.timeout(opts.timeout);
        signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      }
      async function emit(action: Action, task: Task): Promise<void> {
        if (!stdout.write(watchRecord(action, task, opts))) {
          await once(stdout, 'drain', {signal});
        }
      }

      let previous = version.get()?.data_version;
      let seen = snapshot(list(db, cwd));
      options.onWatchReady?.();
      try {
        while (!signal?.aborted && !stdout.destroyed) {
          await delay(opts.poll, undefined, {signal});
          const current = version.get()?.data_version;
          if (current === previous) {
            continue;
          }
          previous = current;
          const next = snapshot(list(db, cwd));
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

  async function add(opts: View, text: string): Promise<void> {
    const description = clean(text);
    const cwd = await scope(opts);
    using db = await openTasks();
    confirm(opts, write(db, () => insert(db, cwd, description)));
  }

  taskCommand('add [description]').description('Add a task from an argument or stdin')
    .addOption(quietOption)
    .addOption(jsonOption)
    .action(async (text: string | undefined, opts: View) => {
      await add(opts, text ?? await readText(stdin));
    });

  taskCommand('del <ids...>')
    .alias('done')
    .alias('rm')
    .description('Remove tasks permanently')
    .action(async (values: string[], opts: View) => {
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

  taskCommand('edit [id] [description]')
    .description('Edit a task or open $EDITOR to create one without an ID')
    .addOption(quietOption)
    .addOption(jsonOption)
    .action(async (
      value: string | undefined,
      text: string | undefined,
      opts: View
    ) => {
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

  taskCommand('mv <id> <dir>').description('Move to another directory and print the new ID')
    .addOption(quietOption)
    .addOption(jsonOption)
    .action(async (value: string, dir: string, opts: View) => {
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
