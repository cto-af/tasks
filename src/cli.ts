#!/usr/bin/env node
import {Command, Option} from 'commander';
import {type Task, get, insert, list, openTasks, write} from './index.js';
import {homedir, tmpdir} from 'node:os';
import {mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {execSync} from 'node:child_process';
import path from 'node:path';

const program = new Command().name('t')
  .description('Manage directory and global task lists')
  .addOption(new Option('-g, --global', 'use the global list').conflicts('directory'))
  .option('-C, --directory <path>', 'select another directory')
  .option('-q, --quiet', 'suppress confirmation output')
  .option('-j, --json', 'print JSON');

function printLine(value: string | number): void {
  process.stdout.write(`${value}\n`);
}

function directory(dir: string): string {
  if (!statSync(dir).isDirectory()) {
    throw new Error(`Expected a directory: ${dir}`);
  }
  return realpathSync(dir);
}

function scope(): string | null {
  const opts = program.opts();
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

function edit(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tasks-'));
  const file = path.join(dir, 'task.txt');
  try {
    writeFileSync(file, text);
    const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
    const arg = process.platform === 'win32' ? '"%TASK_FILE%"' : '"$TASK_FILE"';
    execSync(`${editor} ${arg}`, {stdio: 'inherit', env: {...process.env, TASK_FILE: file}});
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function confirm(id: number): void {
  const {quiet, json} = program.opts();
  if (!quiet) {
    const value = id.toString(36);
    printLine(json ? JSON.stringify(value) : value);
  }
}

function localTime(utc: string): string {
  const date = new Date(utc);
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + (offset * 60000)).toISOString()
    .slice(0, -1);
  const zone = new Date(Math.abs(offset) * 60000).toISOString()
    .slice(11, 16);
  return local + (offset < 0 ? '-' : '+') + zone;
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
}

function display(tasks: Task[], opts: View, single = false): void {
  const rows = tasks.map(task => ({
    ...task,
    id: task.id.toString(36),
    created: localTime(task.created),
  }));
  if (opts.json || program.opts().json) {
    printLine(JSON.stringify(single ? rows[0] : rows));
    return;
  }
  for (const {id, cwd, created, description} of rows) {
    const fields = [id];
    if (!opts.ids) {
      if (opts.all) {
        fields.push(label(cwd));
      }
      if (opts.long) {
        fields.push(created, description);
      } else {
        fields.push(description.replace(/[\r\n].*$/su, ' …'));
      }
    }
    printLine(fields.join('  '));
  }
}

function query(opts: View, search = '', count = false): void {
  const {global, directory: dir} = program.opts();
  if (opts.all && (global || dir)) {
    throw new Error('--all conflicts with --global and --directory');
  }
  using db = openTasks();
  const needle = search.toLowerCase();
  const tasks = list(db, opts.all ? undefined : scope())
    .filter(task => task.description.toLowerCase().includes(needle));
  if (count) {
    printLine(tasks.length);
  } else {
    display(tasks, opts);
  }
}

program.command('list', {isDefault: true}).alias('ls')
  .description('List oldest first')
  .option('-a, --all', 'include all directories and global tasks')
  .option('-j, --json', 'print JSON')
  .option('-l, --long', 'show timestamps and full descriptions')
  .option('--ids', 'print IDs only')
  .action((opts: View) => query(opts));

program.command('find <text>').description('Search descriptions ignoring case')
  .option('-a, --all', 'search all lists')
  .option('-j, --json', 'print JSON')
  .option('-l, --long', 'show timestamps and full descriptions')
  .action((text: string, opts: View) => query(opts, text));

program.command('count').description('Count tasks')
  .option('-a, --all', 'count all lists')
  .action((opts: View) => query(opts, '', true));

program.command('show <id>').description('Show a full task')
  .action((value: string) => {
    using db = openTasks();
    display([get(db, scope(), parseId(value))], {all: true, long: true}, true);
  });

program.command('add [description]').description('Add a task from an argument or stdin')
  .action((text?: string) => {
    const description = clean(text ?? readFileSync(0, 'utf8'));
    using db = openTasks();
    confirm(write(db, () => insert(db, scope(), description)));
  });

program.command('del <ids...>').alias('done')
  .description('Remove tasks permanently')
  .action((values: string[]) => {
    using db = openTasks();
    const cwd = scope();
    write(db, () => {
      const remove = db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?');
      for (const id of values.map(parseId)) {
        if (!remove.run(cwd, id).changes) {
          throw new Error(`No task ${id.toString(36)} in this list`);
        }
      }
    });
  });

program.command('edit <id> [description]').description('Replace text or open $EDITOR')
  .action((value: string, text?: string) => {
    using db = openTasks();
    const cwd = scope();
    const id = parseId(value);
    const task = get(db, cwd, id);
    const description = clean(text ?? edit(task.description));
    const result = db.prepare(`UPDATE tasks SET description = ?
      WHERE cwd IS ? AND id = ? AND created = ? AND description = ?`)
      .run(description, cwd, id, task.created, task.description);
    if (!result.changes) {
      throw new Error('Task changed during editing');
    }
  });

program.command('mv <id> <dir>').description('Move to another directory and print the new ID')
  .action((value: string, dir: string) => {
    using db = openTasks();
    const cwd = scope();
    const target = directory(dir);
    const id = parseId(value);
    confirm(write(db, () => {
      const task = get(db, cwd, id);
      if (cwd === target) {
        return id;
      }
      const next = insert(db, target, task.description, task.created);
      db.prepare('DELETE FROM tasks WHERE cwd IS ? AND id = ?').run(cwd, id);
      return next;
    }));
  });

try {
  program.parse();
} catch (error) {
  program.error(error instanceof Error ? error.message : String(error));
}
