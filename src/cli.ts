#!/usr/bin/env node
import {Command, Option} from 'commander';
import {ExpiredRevisionError, type Task, type TaskChange, Tasks, databasePath} from './index.js';
import {
  type Output,
  type ScopeOptions,
  gitRoot,
  hasColors,
  label,
  listWrapper,
  localTime,
  markdownCode,
  markdownTask,
  milliseconds,
  parseBatch,
  parseRevision,
  queryScope,
  scope,
  sourceLink,
} from './utils.js';
import {completionShell, install} from './install.js';
import type {Readable} from 'node:stream';
import {clean} from './storage.js';
import {once} from 'node:events';
import {openEditor} from './editor.js';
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
  const markdownOption = new Option('-m, --markdown', 'print Markdown')
    .conflicts(['json', 'ids']);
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
    markdown?: boolean;
    removed?: boolean;
    quiet?: boolean;
    ifVersion?: string;
    author?: string;
    batch?: boolean;
    gitRoot?: boolean;
    file?: string;
    line?: string;
  }

  function openWriter({author}: View): Promise<Tasks> {
    return Tasks.open(author === undefined ? {} : {author});
  }

  function versionGuard({ifVersion}: View): {ifVersion?: string} {
    return ifVersion === undefined ? {} : {ifVersion};
  }

  function display(
    tasks: Task[],
    opts: View,
    single = false,
    wrap?: (prefix: string, description: string) => string
  ): void {
    if (opts.json) {
      const jsonZone = Temporal.Now.timeZoneId();
      const rows = tasks.map(task => ({
        ...task,
        created: localTime(task.created, jsonZone),
      }));
      printLine(JSON.stringify(single ? rows[0] : rows));
      return;
    }
    if (opts.markdown) {
      const zone = opts.long ? Temporal.Now.timeZoneId() : undefined;
      const settings = {...opts, zone};
      for (const task of tasks) {
        printLine(markdownTask(task, settings));
      }
      return;
    }
    let zone: string | undefined;
    for (const {id, cwd, created, author, description} of tasks) {
      if (opts.ids) {
        printLine(id);
        continue;
      }
      const fields = [formatId(id)];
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
    using tasks = await Tasks.open();
    const view = await queryScope(tasks, opts);
    const wrap = search === undefined && !opts.json &&
      !opts.markdown && !opts.ids &&
      stdout.isTTY && stdout.columns ?
      await listWrapper(stdout.columns) :
      undefined;
    const rows = search === undefined ? view.list() : view.find(search);
    display(rows, opts, false, wrap);
  }

  function changeRecord(change: TaskChange, opts: View): string {
    const {action, task} = change;
    const end = opts.null ? '\0' : '\n';
    if (opts.json) {
      const zone = Temporal.Now.timeZoneId();
      const created = localTime(task.created, zone);
      const changed = localTime(change.changed, zone);
      return JSON.stringify({
        ...task,
        action,
        actor: change.actor,
        created,
        changed,
        revision: change.revision,
      }) + end;
    }
    if (opts.markdown) {
      const zone = opts.long ? Temporal.Now.timeZoneId() : undefined;
      return markdownTask(task, {...opts, zone}, change) + end;
    }
    const fields = [formatId(task.id, opts.null), action];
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
      .addOption(markdownOption)
      .option('-0, --null', 'terminate records with a NUL byte')
      .option('--since <revision>', 'start after this revision', parseRevision);
  }

  changeCommand('changes')
    .description('Print retained changes after an optional revision')
    .action(async (opts: View & {since?: number}) => {
      using tasks = await Tasks.open();
      const view = await queryScope(tasks, opts);
      const {since} = opts;
      const {changes} = view.changes(since === undefined ? {} : {since});
      for (const change of changes) {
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
      if (stdout.destroyed) {
        return;
      }
      using tasks = await Tasks.open();
      const view = await queryScope(tasks, opts);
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
        const stream = view.watch({
          poll: opts.poll,
          ...(opts.since === undefined ?
            {initial: opts.initial ?? false} :
            {since: opts.since}),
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
      using tasks = await Tasks.open();
      const days = /^\d+$/u.test(opts.days) ? Number(opts.days) : NaN;
      printLine(String(tasks.prune({days, dryRun: opts.dryRun ?? false})));
    });

  program.command('revision')
    .description('Print the latest database-wide change number')
    .action(async () => {
      using tasks = await Tasks.open();
      printLine(String(tasks.revision()));
    });

  program.command('which')
    .description('Print the SQLite database path')
    .addOption(jsonOption)
    .addOption(markdownOption)
    .action((opts: View) => {
      const file = databasePath();
      const text = opts.markdown ? markdownCode(file) : file;
      printLine(opts.json ? JSON.stringify(file) : text);
    });

  program.command('install')
    .description('Set up the database, shell completions, agent skill and VS Code extension')
    .option('-y, --yes', 'create ~/.agents without prompting')
    .option('--no-vscode', 'skip the VS Code extension')
    .action(async (opts: {yes?: boolean; vscode: boolean}) => {
      await install({stdin, stdout, stderr}, opts);
    });

  program.command('completions')
    .description('Print the completion script for $SHELL (bash, zsh, fish)')
    .action(async () => {
      const shell = completionShell();
      const file = new URL(`../completions/t.${shell}`, import.meta.url);
      stdout.write(await readFile(file));
    });

  taskCommand('list').alias('ls')
    .description('List oldest first')
    .option('--ids', 'print IDs only')
    .addOption(allOption)
    .addOption(longOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
    .action((opts: View) => query(opts));

  taskCommand('find <query>')
    .description('Search descriptions with SQLite FTS5')
    .addOption(allOption)
    .addOption(longOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
    .action(async (text: string, opts: View) => {
      await query(opts, text);
    });

  taskCommand('count').description('Count tasks')
    .addOption(allOption)
    .action(async (opts: View) => {
      using tasks = await Tasks.open();
      const view = await queryScope(tasks, opts);
      printLine(String(view.count()));
    });

  taskCommand('show <id>').description('Show a full task')
    .addOption(jsonOption)
    .addOption(markdownOption)
    .action(async (value: string, opts: View) => {
      using tasks = await Tasks.open();
      const view = await scope(tasks, opts);
      const task = view.get(value);
      display([task], {...opts, all: true, long: true}, true);
    });

  function confirm(opts: View, tasks: Task[], printId = false): void {
    if (opts.quiet) {
      return;
    }
    if (opts.json || opts.markdown) {
      display(tasks, opts, !opts.batch && tasks.length === 1);
    } else if (printId) {
      for (const task of tasks) {
        printLine(formatId(task.id));
      }
    }
  }

  async function createTasks(
    opts: View,
    text: string,
    link?: string
  ): Promise<void> {
    const describe = (value: string): string => (link ? `${clean(value)}\n\n${link}` : value);
    const descriptions = opts.batch ? parseBatch(text) : undefined;
    using tasks = await openWriter(opts);
    const view = await scope(tasks, opts);
    const created = descriptions ?
      view.addMany(descriptions.map(describe)) :
      [view.add(describe(text))];
    confirm(opts, created, true);
  }

  taskCommand('add [description]')
    .alias('a')
    .description('Add a task from an argument or stdin')
    .option('--no-git-root', 'use this directory instead of the Git root')
    .option('-f, --file <filename>', 'append a Markdown source link')
    .option('--line <number>', 'source line for --file (default: 1)')
    .option('--batch', 'add a JSON array of tasks atomically')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
    .action(async (text: string | undefined, opts: View) => {
      const target = opts.gitRoot && !opts.global && !opts.directory ?
        {...opts, directory: await gitRoot()} :
        opts;
      const link = sourceLink(
        opts.file,
        opts.line,
        target.directory,
        opts.directory ?? process.cwd()
      );
      await createTasks(target, text ?? await readText(stdin), link);
    });

  taskCommand('del <ids...>')
    .alias('done')
    .alias('rm')
    .alias('d')
    .description('Remove tasks (also rm or d)')
    .addOption(authorOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
    .addOption(versionOption)
    .action(async (values: string[], opts: View) => {
      using tasks = await openWriter(opts);
      const view = await scope(tasks, opts);
      if (opts.ifVersion !== undefined && values.length !== 1) {
        throw new Error('--if-version requires exactly one task ID');
      }
      const [first] = values;
      const removed = values.length === 1 && first !== undefined ?
        [view.remove(first, versionGuard(opts))] :
        view.removeMany(values);
      confirm({...opts, removed: true}, removed);
    });

  taskCommand('edit [id] [description]')
    .description('Edit a task or open $EDITOR to create one without an ID')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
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
        await createTasks(opts, await openEditor('', streams));
        return;
      }
      using tasks = await openWriter(opts);
      const view = await scope(tasks, opts);
      const task = view.get(value, versionGuard(opts));
      const description = text ?? await openEditor(task.description, streams);
      const updated = view.edit(task, description);
      confirm(opts, [updated]);
    });

  taskCommand('mv <id> <dir>').description('Move to another directory and print the new ID')
    .addOption(authorOption)
    .addOption(quietOption)
    .addOption(jsonOption)
    .addOption(markdownOption)
    .addOption(versionOption)
    .action(async (value: string, dir: string, opts: View) => {
      using tasks = await openWriter(opts);
      const view = await scope(tasks, opts);
      const target = await tasks.directory(dir);
      const next = view.move(value, target, versionGuard(opts));
      confirm(opts, [next], true);
    });

  return program;
}

if (import.meta.main) {
  const program = createProgram();
  try {
    await program.parseAsync();
  } catch (error) {
    if (error instanceof ExpiredRevisionError) {
      program.error(`${error.message} Resync with t watch --initial.`);
    }
    program.error(error instanceof Error ? error.message : String(error));
  }
}
