#!/usr/bin/env node
import {Command, Option} from 'commander';
import type {Readable, Writable} from 'node:stream';
import {type Task, databasePath, get, insert, list, openTasks, write} from './index.js';
import {homedir, tmpdir} from 'node:os';
import {mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import path from 'node:path';
import {text as readText} from 'node:stream/consumers';
import {spawn} from 'node:child_process';
import {styleText} from 'node:util';

type Output = Writable & {isTTY?: boolean; columns?: number};

export interface ProgramOptions {
  stdin?: Readable;
  stdout?: Output;
  stderr?: Output;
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
    .addOption(new Option('-a, --all', 'all lists (list, find, count)')
      .conflicts(['global', 'directory']))
    .option('-l, --long', 'timestamps and full descriptions (list, find)')
    .configureHelp({showGlobalOptions: true, sortOptions: true})
    .hook('preAction', (_, cmd) => {
      const {all, long} = cmd.optsWithGlobals();
      if (all && !['list', 'find', 'count'].includes(cmd.name())) {
        cmd.error('--all requires list, find or count');
      }
      if (long && !['list', 'find'].includes(cmd.name())) {
        cmd.error('--long requires list or find');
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

  async function edit(text: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'tasks-'));
    const file = path.join(dir, 'task.txt');
    try {
      await writeFile(file, text);
      const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
      const arg = process.platform === 'win32' ? '"%TASK_FILE%"' : '"$TASK_FILE"';
      const child = spawn(`${editor} ${arg}`, {
        shell: true,
        stdio: [
          stdin === process.stdin ? 'inherit' : 'pipe',
          stdout === process.stdout ? 'inherit' : 'pipe',
          stderr === process.stderr ? 'inherit' : 'pipe',
        ],
        env: {...process.env, TASK_FILE: file},
      });
      if (child.stdin) {
        stdin.pipe(child.stdin);
      }
      child.stdout?.pipe(stdout, {end: false});
      child.stderr?.pipe(stderr, {end: false});
      const [code, signal] = await once(child, 'close');
      if (code !== 0) {
        throw new Error(`Editor failed (${signal ?? code})`);
      }
      return await readFile(file, 'utf8');
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  }

  function style(
    format: Parameters<typeof styleText>[0],
    text: string
  ): string {
    return stdout.isTTY ? styleText(format, text, {stream: stdout}) : text;
  }

  function confirm({quiet, json}: View, id: number): void {
    if (!quiet) {
      const value = id.toString(36);
      printLine(json ? JSON.stringify(value) : style('cyan', value));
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
    json?: boolean;
    quiet?: boolean;
    global?: boolean;
    directory?: string;
  }

  function display(tasks: Task[], opts: View, single = false): void {
    const zone = Temporal.Now.timeZoneId();
    const rows = tasks.map(task => ({
      ...task,
      id: task.id.toString(36),
      created: Temporal.Instant.from(task.created)
        .toZonedDateTimeISO(zone)
        .toString({timeZoneName: 'never', fractionalSecondDigits: 0}),
    }));
    if (opts.json) {
      printLine(JSON.stringify(single ? rows[0] : rows));
      return;
    }
    for (const {id, cwd, created, description} of rows) {
      const fields = [opts.ids ? id : style('cyan', id)];
      if (!opts.ids) {
        if (opts.all) {
          fields.push(style(cwd === null ? 'magenta' : 'green', label(cwd)));
        }
        if (opts.long) {
          fields.push(style('dim', created), description);
        } else {
          fields.push(description.replace(/[\r\n].*$/su, ' …'));
        }
      }
      printLine(fields.join('  '));
    }
  }

  async function query(opts: View, search = '', count = false): Promise<void> {
    using db = await openTasks();
    const needle = search.toLowerCase();
    const tasks = list(db, opts.all ? undefined : await scope(opts))
      .filter(task => task.description.toLowerCase().includes(needle));
    if (count) {
      printLine(String(tasks.length));
    } else {
      display(tasks, opts);
    }
  }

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

  program.command('find <text>').description('Search descriptions ignoring case')
    .action(async (text: string, _, cmd: Command) => {
      await query(cmd.optsWithGlobals(), text);
    });

  program.command('count').description('Count tasks')
    .action((_, cmd: Command) => query(cmd.optsWithGlobals(), '', true));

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
      if (value === undefined) {
        await add(opts, await edit(''));
        return;
      }
      using db = await openTasks();
      const cwd = await scope(opts);
      const id = parseId(value);
      const task = get(db, cwd, id);
      const description = clean(text ?? await edit(task.description));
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
