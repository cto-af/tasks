import {PassThrough, Readable, Writable} from 'node:stream';
import {insert, openTaskDatabase, write} from '#storage';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {Tasks} from '@cto.af/tasks';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {fixture} from './fixture.ts';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';
import {test} from 'node:test';

const url = pathToFileURL(path.resolve('lib/cli.js'));
const {createProgram}: typeof import('../lib/cli.js') = await import(url.href);

async function run(args: string[], input = ''): Promise<string> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = Readable.from([input]);
  const program = createProgram({stdin, stdout, stderr});
  for (const command of [program, ...program.commands]) {
    command.exitOverride();
  }
  let output = '';
  stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
  });
  await program.parseAsync(args, {from: 'user'});
  assert.equal(stderr.read(), null);
  return output.replace(/\n$/u, '');
}

test('command options are limited to commands that use them', async () => {
  assert.deepEqual(createProgram().options, []);
  for (const args of [
    ['which', '-g'],
    ['completions', '-C', '.'],
    ['count', '-j'],
    ['show', '-l', '0'],
    ['find', '-q', 'task'],
    ['show', '--author', 'test', '0'],
  ]) {
    await assert.rejects(run(args), /unknown option/u);
  }
});

test('each list allocates independent IDs and reuses gaps', async t => {
  const {dir} = await fixture(t);
  assert.equal(await run(['add', 'first']), ' 0');
  assert.equal(await run(['add', 'second']), ' 1');
  assert.equal(await run(['add', '-g', 'global']), ' 0');
  assert.equal(await run(['add', '-C', dir, 'other']), ' 0');
  await assert.rejects(run(['del', '0', '9']), /No task 9/u);
  assert.equal(await run(['count']), '2');
  await run(['done', '0']);
  assert.equal(await run(['add', '--', '-third']), ' 0');
  assert.equal(await run([]), ' 1  second\n 0  -third');
  assert.equal(await run(['ls', '-g']), ' 0  global');
  const long = await run(['ls', '-l', '-g']);
  assert.match(long, /^ 0 {2}\d{4}-.*global$/u);
  assert.equal(await run(['ls', '-lg']), long);
  assert.equal(await run(['ls', '-gl']), long);
  assert.equal(await run(['find', '-lg', 'global']), long);
  assert.equal(await run(['-lg']), long);
  await assert.rejects(run(['del', '-a', '0']), /unknown option/u);
  await assert.rejects(run(['add', '-l', 'invalid']), /unknown option/u);
  await assert.rejects(run(['ls', '-ag']), /cannot be used/u);
  await assert.rejects(run(['ls', '-C', dir, '-lg']), /cannot be used/u);
  assert.equal(await run(['list', '-C', dir]), ' 0  other');
  assert.equal(await run(['count', '--all']), '4');
  assert.match(await run(['ls', '-a']), /\[global\] {2}global/u);
  await assert.rejects(run(['ls', '-ga']), /cannot be used/u);
  await assert.rejects(run(['del', '0!']), /Invalid task ID/u);
  await run(['del', '0', '1']);
  assert.equal(await run([]), '');
});

test('a and d support scoped stdin and guarded deletion', async t => {
  await fixture(t);
  const task = JSON.parse(await run(['a', '-gj'], 'from stdin'));
  assert.equal(task.description, 'from stdin');
  const deleted = await run(['d', '-gj', task.id, '--if-version', task.version]);
  assert.deepEqual(JSON.parse(deleted), task);
  assert.equal(await run(['count', '-g']), '0');
});

test('rm deletes multiple tasks atomically in the selected list', async t => {
  await fixture(t);
  await run(['add', 'local']);
  await run(['add', '-g', 'first']);
  await run(['add', '-g', 'second']);
  await assert.rejects(run(['rm', '-g', '0', '2']), /No task 2/u);
  await run(['rm', '-g', '0', '1']);
  assert.equal(await run(['ls', '-g']), '');
  assert.equal(await run([]), ' 0  local');
});

test('add strips a final newline from single-line arguments and stdin', async t => {
  await fixture(t);
  await run(['add', 'argument\n']);
  await run(['add'], 'stdin\r\n');
  const [first, second] = JSON.parse(await run(['ls', '-j']));
  assert.equal(first.description, 'argument');
  assert.equal(second.description, 'stdin');
  assert.equal(await run(['ls']), ' 0  argument\n 1  stdin');
});

test('stdin, local timestamps, editing and moving', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('TZ', 'Asia/Kathmandu');
  await assert.rejects(run(['add'], '  \n'), /Empty task description/u);
  assert.equal(await run(['add', '-q', '-g', 'quiet']), '');
  await run(['del', '-g', '0']);
  await run(['add'], 'one\ntwo\r\n\n');
  assert.equal(await run(['find', 'TWO']), ' 0  one …');
  const task = JSON.parse(await run(['show', '0', '-j']));
  assert.equal(task.description, 'one\ntwo');
  assert.match(task.created, /\+05:45$/u);
  await run(['edit', '0', 'changed']);
  await run(['add', '-C', dir, 'occupied']);
  assert.equal(await run(['mv', '0', dir]), ' 1');
  assert.equal(await run(['count']), '0');
  const [moved] = JSON.parse(await run(['ls', '-aj']));
  assert.equal(moved.created, task.created);
  assert.equal(moved.description, 'changed');
  assert.equal(moved.id, '1');
});

test('base36 IDs accept uppercase input and reuse lowercase IDs', async t => {
  const {file} = await fixture(t);
  using tasks = await Tasks.open({file});
  tasks.global.addMany(Array.from({length: 36}, (_, i) => String(i)));
  assert.equal(await run(['add', '-g', 'next']), '10');
  const rows = (await run(['ls', '-g'])).split('\n');
  assert.equal(rows[35], ' z  35');
  assert.equal(rows[36], '10  next');
  assert.match(await run(['show', '-g', 'A']), /^ a {2}\[global\]/u);
  await run(['del', '-g', 'A']);
  assert.equal(await run(['add', '-g', 'again']), ' a');
  assert.equal(await run(['count', '-g']), '37');
});

test('completions selects the script for the current shell', async t => {
  const {setEnv} = await fixture(t);
  for (const shell of ['bash', 'zsh', 'fish']) {
    setEnv('SHELL', `/bin/${shell}`);
    const expected = await readFile(`completions/t.${shell}`, 'utf8');
    assert.equal(await run(['completions']), expected.replace(/\n$/u, ''));
  }
  setEnv('SHELL', 'unknown');
  await assert.rejects(run(['completions']), /Unsupported shell/u);
  setEnv('SHELL');
  await assert.rejects(run(['completions']), /SHELL is unset/u);
});

test('CLI entry point writes exact output and reports failures', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('SHELL', '/bin/fish');
  const cli = path.resolve('lib/cli.js');
  const options = {cwd: dir, encoding: 'utf8'} as const;
  const result = spawnSync(process.execPath, [cli, 'completions'], options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, await readFile('completions/t.fish', 'utf8'));
  assert.equal(result.stderr, '');
  const failure = spawnSync(process.execPath, [cli, 'show', '0'], options);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /No task 0/u);
});

test('edit creates and updates tasks only on success', async t => {
  const {dir, setEnv} = await fixture(t);
  const editor = path.join(dir, 'test editor.cjs');
  await writeFile(editor, `
    require('node:fs/promises').writeFile(process.argv.at(-1), process.env.EDIT_TEXT)
      .then(() => { process.exitCode = Number(process.env.EXIT_CODE); });
  `);
  setEnv('EDITOR', `"${process.execPath}" "${editor}"`);
  await run(['add', 'original']);
  setEnv('EDIT_TEXT', 'edited');
  setEnv('EXIT_CODE', '1');
  await assert.rejects(run(['edit']), /Editor failed/u);
  await assert.rejects(run(['edit', '0']), /Editor failed/u);
  assert.equal(await run([]), ' 0  original');
  setEnv('EXIT_CODE', '0');
  await run(['edit', '0']);
  assert.equal(await run([]), ' 0  edited');
  setEnv('EDIT_TEXT', '  ');
  await assert.rejects(run(['edit']), /Empty task description/u);
  setEnv('EDIT_TEXT', 'new task\n');
  assert.equal(await run(['edit']), ' 1');
  assert.equal(await run([]), ' 0  edited\n 1  new task');
  assert.equal(await run(['edit', '-gj']), await run(['show', '-gj', '0']));
  assert.equal(await run(['ls', '-g']), ' 0  new task');
});

test('which resolves the database path without creating it', async t => {
  const {dir, file, setEnv} = await fixture(t);
  assert.equal(await run(['which']), file);
  setEnv('T_DATABASE', path.relative(process.cwd(), file));
  assert.equal(await run(['which']), file);
  assert.equal(JSON.parse(await run(['which', '-j'])), file);
  assert.deepEqual(await readdir(dir), []);
  setEnv('T_DATABASE', ':memory:');
  assert.equal(await run(['which']), ':memory:');
});

test('Markdown renders full task checklists and guarded output formats', async t => {
  const {file} = await fixture(t);
  assert.equal(await run(['which', '-m']), `\`${file}\``);
  assert.equal(await run(['ls', '--markdown']), '');
  await assert.rejects(run(['add', '-jm', 'invalid']), /cannot be used/u);
  await assert.rejects(run(['ls', '-m', '--ids']), /cannot be used/u);
  const text = 'Review *docs* & <tags>\n- [ ] nested';
  const item = '- [ ] `0` Review \\*docs\\* &amp; &lt;tags&gt;<br>- \\[ \\] nested';
  assert.equal(await run(['a', '-m', text]), item);
  assert.equal(await run(['-m']), item);
  assert.equal(await run(['find', '--markdown', 'docs']), item);
  assert.equal(await run(['edit', '-m', '0', 'updated']), '- [ ] `0` updated');
  assert.equal(await run(['d', '-m', '0']), '- [x] `0` updated');
  assert.equal(await run(['changes', '-m0', '--since', '1']), '- [ ] `0` **ed** updated\0- [x] `0` **rm** updated\0');
});

test('Markdown includes scope, creation time and author or actor', async t => {
  await fixture(t);
  await run(['add', '-g', '--author', 'a`b', 'first']);
  await run(['edit', '-g', '--author', 'alice', '0', 'second']);
  const {created} = JSON.parse(await run(['show', '-gj', '0']));
  const item = `- [ ] \`0\` \`[global]\` \`${created}\` \`\` a\`b \`\` second`;
  assert.equal(await run(['ls', '-alm']), item);
  assert.equal(await run(['show', '-gm', '0']), item);
  const event = `- [ ] \`0\` **ed** \`[global]\` \`${created}\` \`alice\` second`;
  assert.equal(await run(['changes', '-alm', '--since', '1']), event);
  assert.equal(await run(['watch', '-am', '--initial', '--timeout', '50']), '- [ ] `0` **ad** `[global]` second');
  await run(['add', '--author', ' ', 'anonymous']);
  assert.match(await run(['ls', '-ml']), /`-` anonymous$/u);
});

test('compact and ID-only lists skip timestamp conversion', async t => {
  await fixture(t);
  await run(['add', 'example']);
  const zone = t.mock.method(Temporal.Now, 'timeZoneId');
  const parse = t.mock.method(Temporal.Instant, 'from');
  assert.equal(await run(['ls']), ' 0  example');
  assert.equal(await run(['ls', '-l', '--ids']), '0');
  assert.equal(zone.mock.callCount(), 0);
  assert.equal(parse.mock.callCount(), 0);
});

test('stored UTC timestamps use the local offset at each instant', async t => {
  const {file, setEnv} = await fixture(t);
  setEnv('TZ', 'America/Denver');
  using db = await openTaskDatabase({file, author: 'alice'});
  write(db, () => {
    insert(db, null, 'after', '2026-03-08T09:00:00.000Z');
    insert(db, null, 'before', '2026-03-08T08:59:59.999Z');
  });
  assert.equal(await run(['ls', '-lg']), [
    ' 1  2026-03-08T01:59:59-07:00  alice  before',
    ' 0  2026-03-08T03:00:00-06:00  alice  after',
  ].join('\n'));
});

test('piped task output stays plain even when color is forced', async t => {
  const {setEnv} = await fixture(t);
  setEnv('FORCE_COLOR', '1');
  assert.equal(await run(['add', '-g', 'example']), ' 0');
  assert.equal(await run(['ls', '-a']), ' 0  [global]  example');
  assert.equal(await run(['count', '-g']), '1');
  assert.equal(await run(['ls', '-g', '--ids']), '0');
});

test('Commander routes help and errors through supplied streams', async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const program = createProgram({stdout, stderr});
  program.outputHelp();
  const help = stdout.read().toString() as string;
  assert.match(help, /Usage: t/u);
  const names = Array.from(help.matchAll(/^ {2}[a-z]+/gmu), m => m[0].trim());
  assert.ok(names.includes('add') && names.includes('watch'));
  assert.deepEqual(names, names.toSorted());
  assert.equal(stderr.read(), null);
  program.outputHelp({error: true});
  assert.match(stderr.read().toString(), /Usage: t/u);
  for (const command of program.commands) {
    command.exitOverride();
  }
  await assert.rejects(program.parseAsync(['ls', '--invalid'], {from: 'user'}));
  assert.match(stderr.read().toString(), /unknown option/u);
  assert.equal(stdout.read(), null);
});

test('moving within a list keeps the ID and rejects file destinations', async t => {
  const {file} = await fixture(t);
  await run(['add', 'first']);
  await run(['add', 'second']);
  await run(['rm', '0']);
  const before = await run(['ls', '-j']);
  assert.equal(await run(['mv', '1', '.']), ' 1');
  await assert.rejects(run(['mv', '1', file]), /Expected a directory/u);
  assert.equal(await run(['ls', '-j']), before);
});

test('an editor cannot overwrite a concurrent change', async t => {
  const {dir, setEnv} = await fixture(t);
  const editor = path.join(dir, 'concurrent.mjs');
  await writeFile(editor, `
    import {createProgram} from ${JSON.stringify(url.href)};
    await createProgram().parseAsync(['edit', '0', 'newer'], {from: 'user'});
  `);
  setEnv('EDITOR');
  setEnv('VISUAL', `"${process.execPath}" "${editor}"`);
  await run(['add', 'original']);
  await assert.rejects(
    createProgram().parseAsync(['edit', '0'], {from: 'user'}),
    /Task changed during editing/u
  );
  assert.equal(await run([]), ' 0  newer');
});

test('TTY output styles task IDs and keeps machine output plain', async t => {
  const {setEnv} = await fixture(t);
  setEnv('NO_COLOR');
  setEnv('NODE_DISABLE_COLORS');
  setEnv('FORCE_COLOR', '1');
  const stdout = Object.assign(new PassThrough(), {isTTY: true});
  const program = createProgram({stdout});
  assert.equal(program.configureOutput().getOutHasColors?.(), true);
  await program.parseAsync(['add', 'example'], {from: 'user'});
  assert.equal(stdout.read().toString(), '\x1B[36m 0\x1B[39m\n');
  await createProgram({stdout}).parseAsync(['ls', '--ids'], {from: 'user'});
  assert.equal(stdout.read().toString(), '0\n');
  await createProgram({stdout}).parseAsync(['ls', '-j'], {from: 'user'});
  assert.equal(JSON.parse(stdout.read().toString())[0].id, '0');
});

test('find supports FTS5 expressions and tracks edits, moves and deletion', async t => {
  const {dir} = await fixture(t);
  await run(['add', 'Review parser']);
  await run(['add', '-g', 'Parser release notes']);
  await run(['add', '-C', dir, 'Review notes']);
  assert.equal(await run(['find', 'parse']), '');
  assert.equal(await run(['find', 'par* AND review']), ' 0  Review parser');
  assert.equal(await run(['find', '-g', '"release notes"']), ' 0  Parser release notes');
  assert.equal(await run(['find', '-C', dir, 'review NOT parser']), ' 0  Review notes');
  const all = JSON.parse(await run(['find', '-aj', 'parser OR notes']));
  assert.deepEqual(all.map((task: {description: string}) => task.description), [
    'Review parser',
    'Parser release notes',
    'Review notes',
  ]);
  await run(['edit', '0', 'Finish docs']);
  assert.equal(await run(['find', 'parser']), '');
  await run(['mv', '0', dir]);
  assert.equal(await run(['find', 'docs']), '');
  assert.equal(await run(['find', '-C', dir, 'docs']), ' 1  Finish docs');
  await run(['rm', '-C', dir, '1']);
  assert.equal(await run(['find', '-a', 'docs']), '');
  await assert.rejects(run(['find', '"unfinished']), /unterminated string/u);
});

test('watch timeout ends cleanly and validates milliseconds', {timeout: 2000}, async t => {
  await fixture(t);
  const watch = createProgram().commands.find(cmd => cmd.name() === 'watch');
  assert.equal(watch?.opts().poll, 500);
  assert.equal(await run(['watch', '--timeout', '25']), '');
  await assert.rejects(run(['watch', '--poll', '0']), /milliseconds/u);
  await assert.rejects(run(['ls', '--poll', '10']), /unknown option/u);
  for (const value of ['-1', '1.5', '10ms', '2147483648']) {
    await assert.rejects(run(['watch', '--timeout', value]), /milliseconds/u);
    await assert.rejects(run(['watch', '--poll', value]), /milliseconds/u);
  }
  await assert.rejects(run(['ls', '--timeout', '10']), /unknown option/u);
});

test('watch streams task changes only in the requested scope', {timeout: 5000}, async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('TZ', 'Asia/Kathmandu');
  await run(['add', 'existing']);
  await run(['add', 'remove me']);
  const controller = new AbortController();
  t.after(() => controller.abort());

  async function start(args: string[]): Promise<{
    done: Promise<unknown>;
    output(): string;
  }> {
    const ready = Promise.withResolvers<undefined>();
    const stdout = new PassThrough();
    let output = '';
    stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
    });
    const program = createProgram({
      stdout,
      signal: controller.signal,
      onWatchReady: () => ready.resolve(undefined),
    });
    const done = program.parseAsync(['watch', '--poll', '50', ...args], {from: 'user'});
    await Promise.race([ready.promise, done]);
    return {output: () => output, done};
  }

  await assert.rejects(run(['ls', '--null']), /unknown option/u);
  const local = await start([]);
  const global = await start(['-0gl']);
  const all = await start(['--all', '-0']);
  const other = await start(['-C', dir, '-j']);
  await delay(75);
  assert.equal(all.output(), '');
  await run(['edit', '0', 'changed']);
  await run(['rm', '1']);
  await run(['add', 'one\ntwo']);
  await run(['add', '-g', '--author', 'alice', 'global']);
  await run(['add', '-C', dir, 'other']);
  await t.waitFor(() => {
    assert.ok(local.output() && global.output() && other.output());
    assert.ok(all.output().includes('other'));
  });
  const changes = [' 0  ed  changed', ' 1  rm  remove me', ' 1  ad  one\ntwo'];
  assert.equal(local.output(), `${changes.join('\n')}\n`);
  assert.match(global.output(), /^ 0 {2}ad {2}\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:45 {2}alice {2}global\0$/u);
  assert.deepEqual(all.output().split('\0'), [
    ...changes,
    ' 0  ad  global',
    ' 0  ad  other',
    '',
  ]);
  assert.equal(JSON.parse(other.output()).action, 'ad');
  await run(['rm', '1']);
  await run(['add', 'reused']);
  await run(['edit', '-C', dir, '0', 'updated']);
  await t.waitFor(() => {
    assert.match(local.output(), /reused/u);
    assert.match(other.output(), /updated/u);
  });
  changes.push(' 1  rm  one\ntwo', ' 1  ad  reused');
  assert.equal(local.output(), `${changes.join('\n')}\n`);
  await run(['rm', '-C', dir, '0']);
  await t.waitFor(() => assert.match(other.output(), /"action":"rm"/u));
  const events = other.output().trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const records = events.map(({action, description}) => [action, description]);
  assert.deepEqual(records, [
    ['ad', 'other'],
    ['ed', 'updated'],
    ['rm', 'updated'],
  ]);
  controller.abort();
  await Promise.all([local.done, global.done, all.done, other.done]);
});

test('watch propagates a blocked output stream failure', {timeout: 3000}, async t => {
  await fixture(t);
  const ready = Promise.withResolvers<undefined>();
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback): void {
      setImmediate(callback, new Error('output failed'));
    },
  });
  const program = createProgram({
    stdout,
    signal: t.signal,
    onWatchReady: () => ready.resolve(undefined),
  });
  const args = ['watch', '-l', '--poll', '10', '--timeout', '400'];
  const done = program.parseAsync(args, {from: 'user'});
  await Promise.race([ready.promise, done]);
  await run(['add', 'example']);
  await assert.rejects(done, /output failed/u);
});

test('watch stops when the output stream closes', {timeout: 2000}, async t => {
  await fixture(t);
  const stdout = new PassThrough();
  const program = createProgram({stdout, onWatchReady: () => stdout.destroy()});
  await program.parseAsync(['watch'], {from: 'user'});
  assert.equal(stdout.destroyed, true);
  await createProgram({stdout}).parseAsync(['watch'], {from: 'user'});
});

test('guarded mutations preserve identity and reject stale versions', async t => {
  const {dir} = await fixture(t);
  await run(['add', 'original']);
  const first = JSON.parse(await run(['show', '0', '-j']));
  const guard = ['--if-version', first.version];
  await run(['edit', '0', 'updated', ...guard]);
  const [edited] = JSON.parse(await run(['find', 'updated', '-j']));
  assert.equal(edited.uuid, first.uuid);
  assert.notEqual(edited.version, first.version);
  await assert.rejects(run(['edit', '0', 'lost', ...guard]), /Version conflict/u);
  await assert.rejects(run(['mv', '0', dir, ...guard]), /Version conflict/u);
  await assert.rejects(run(['rm', '0', ...guard]), /Version conflict/u);
  await run(['add', '-C', dir, 'occupied']);
  await run(['mv', '0', dir, '--if-version', edited.version]);
  const moved = JSON.parse(await run(['show', '-C', dir, '1', '-j']));
  assert.equal(moved.uuid, first.uuid);
  assert.notEqual(moved.version, edited.version);
  assert.equal(moved.description, 'updated');
  await run(['done', '-C', dir, '1', '--if-version', moved.version]);
  assert.equal(await run(['count', '-C', dir]), '1');
});

test('reused IDs reject prior versions even for identical descriptions', async t => {
  await fixture(t);
  await run(['add', '-g', 'same']);
  const first = JSON.parse(await run(['show', '-g', '0', '-j']));
  const guard = ['--if-version', first.version];
  await run(['del', '-g', '0', ...guard]);
  await run(['add', '-g', 'same']);
  const [next] = JSON.parse(await run(['ls', '-gj']));
  assert.notEqual(next.uuid, first.uuid);
  await assert.rejects(run(['rm', '-g', '0', ...guard]), /Version conflict/u);
  await assert.rejects(run(['edit', '-g', ...guard]), /requires a task ID/u);
  await assert.rejects(run(['del', '-g', '0', '1', ...guard]), /exactly one/u);
  assert.equal(await run(['count', '-g']), '1');
});

test('revision tracks all scopes and watch preserves changes within a poll', async t => {
  const {setEnv} = await fixture(t);
  setEnv('TZ', 'Asia/Kathmandu');
  assert.equal(await run(['revision']), '0');
  await run(['add', '-g', 'global']);
  const ready = Promise.withResolvers<undefined>();
  const stdout = new PassThrough();
  const controller = new AbortController();
  t.after(() => controller.abort());
  let output = '';
  stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
  });
  const program = createProgram({
    stdout,
    signal: controller.signal,
    onWatchReady: () => ready.resolve(undefined),
  });
  const done = program.parseAsync(['watch', '-j0', '--poll', '25'], {from: 'user'});
  await Promise.race([ready.promise, done]);
  using tasks = await Tasks.open();
  const task = tasks.current.add('temporary');
  tasks.current.remove(tasks.current.edit(task, 'edited'));
  await t.waitFor(() => assert.match(output, /"action":"rm"/u));
  controller.abort();
  await done;
  assert.equal(await run(['revision']), '4');
  const events = output.split('\0').slice(0, -1)
    .map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => [e.revision, e.action, e.description]), [
    [2, 'ad', 'temporary'],
    [3, 'ed', 'edited'],
    [4, 'rm', 'edited'],
  ]);
  assert.match(events[0].changed, /\+05:45$/u);
});

test('changes and watch resume after an exclusive revision', async t => {
  await fixture(t);
  await run(['add', 'first']);
  await run(['add', '-g', 'global']);
  await run(['edit', '0', 'updated']);
  await run(['add', 'gone']);
  await run(['rm', '1']);
  assert.equal(await run(['changes', '-g']), ' 0  ad  global');
  assert.equal(await run(['changes', '--since', '5']), '');
  const args = ['-j0', '--since', '1'];
  const history = await run(['changes', ...args]);
  assert.deepEqual(history.split('\0').slice(0, -1)
    .map(line => {
      const {revision, action} = JSON.parse(line);
      return [revision, action];
    }), [[3, 'ed'], [4, 'ad'], [5, 'rm']]);
  const watch = ['watch', '--timeout', '100', '--poll', '1000'];
  assert.equal(await run([...watch, ...args]), history);
  assert.equal(await run([...watch, '--initial']), ' 0  ad  updated');
  assert.equal(await run([...watch, '--initial', '-a']), ' 0  ad  global\n 0  ad  updated');
  await assert.rejects(run([...watch, '--initial', '--since', '0']), /cannot be used/u);
  for (const value of ['-1', '1.5', '1e3', '9007199254740992']) {
    await assert.rejects(run(['changes', '--since', value]), /revision/u);
  }
});

test('mutation JSON preserves the author and records each writer', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('USER', 'alice');
  setEnv('T_AUTHOR');
  const added = await run(['add', '-j', 'first']);
  assert.equal(added, await run(['show', '-j', '0']));
  assert.equal(JSON.parse(added).author, 'alice');
  setEnv('T_AUTHOR', 'CODEX');
  const edited = await run(['edit', '-j', '0', 'second']);
  assert.equal(edited, await run(['show', '-j', '0']));
  assert.equal(JSON.parse(edited).author, 'alice');
  assert.match(await run(['show', '0']), / {2}alice {2}second$/u);
  assert.match(await run(['changes', '-l']), / {2}CODEX {2}second$/u);
  assert.equal(await run(['edit', '-j', '0', 'second']), edited);
  const moved = await run(['mv', '-j', '--author', 'bob', '0', dir]);
  assert.equal(moved, await run(['show', '-C', dir, '-j', '0']));
  assert.equal(await run(['done', '-C', dir, '-j', '0']), moved);
  assert.match(await run(['changes', '-al']), / {2}CODEX {2}second$/u);
  const events = (await run(['changes', '-aj'])).split('\n')
    .map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => [e.action, e.actor]), [
    ['ad', 'alice'],
    ['ed', 'CODEX'],
    ['rm', 'bob'],
    ['ad', 'bob'],
    ['rm', 'CODEX'],
  ]);
  assert.ok(events.every(e => e.author === 'alice'));
});

test('multi-delete JSON returns snapshots in argument order after commit', async t => {
  const {setEnv} = await fixture(t);
  setEnv('T_AUTHOR', 'CODEX');
  const a = JSON.parse(await run(['add', '-gj', 'a']));
  const b = JSON.parse(await run(['add', '-gj', '--author', 'bob', 'b']));
  assert.equal(a.author, 'CODEX');
  assert.equal(b.author, 'bob');
  await assert.rejects(run(['del', '-gj', '1', '9']), /No task 9/u);
  assert.deepEqual(JSON.parse(await run(['rm', '-gj', '1', '0'])), [b, a]);
});

test('add finds the closest Git root unless scope is explicit', async t => {
  const {dir} = await fixture(t);
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  process.chdir(dir);
  const root = process.cwd();
  assert.equal(JSON.parse(await run(['add', '-j', 'outside'])).cwd, root);
  await mkdir('.git');
  await mkdir('nested/src', {recursive: true});
  process.chdir('nested/src');
  const cwd = process.cwd();
  const nested = path.dirname(cwd);
  const task = JSON.parse(await run(['a', '-j', '-f', 'file.ts'], 'check'));
  assert.equal(task.cwd, root);
  assert.equal(task.description, 'check\n\n[Source](nested/src/file.ts#L1)');
  assert.equal(await run(['ls']), '');
  await writeFile('../.git', 'gitdir: ../.git/worktrees/nested');
  const batch = JSON.parse(await run(['add', '--batch', '-j', '["item"]']));
  assert.equal(batch[0].cwd, nested);
  await run(['add', '--no-git-root', 'local']);
  assert.equal(await run(['ls']), ' 0  local');
  assert.equal(JSON.parse(await run(['add', '-C', '.', '-j', 'here'])).cwd, cwd);
  assert.equal(JSON.parse(await run(['add', '-gj', 'global'])).cwd, null);
});

test('add appends project-relative source links', async t => {
  const {dir} = await fixture(t);
  const file = path.join(dir, 'src', 'example (#1).ts');
  const args = ['a', '-C', dir, '-f', file, '--line', '12', '-j'];
  const task = JSON.parse(await run(args, 'Review\nthis\r\n'));
  assert.equal(task.description, 'Review\nthis\n\n[Source](src/example%20%28%231%29.ts#L12)');
  const batch = JSON.parse(await run(['add', '--file', 'a.ts', '--batch', '-j'], '["a","b"]'));
  assert.deepEqual(batch.map((item: {description: string}) => item.description), ['a\n\n[Source](a.ts#L1)', 'b\n\n[Source](a.ts#L1)']);
  await assert.rejects(run(args, ' '), /Empty task/u);
  await assert.rejects(run(['add', '--line', '2']), /requires --file/u);
  await assert.rejects(run(['add', '-f', '../outside']), /inside the project/u);
  for (const line of ['0', '-1', '1.2', '9007199254740992']) {
    await assert.rejects(run(['add', '-f', 'a.ts', '--line', line]), /positive integer/u);
  }
});

test('batch creation returns committed tasks in input order and reuses gaps', async t => {
  await fixture(t);
  const args = ['add', '--batch', '-g'];
  assert.equal(await run(args, '["a","b","c"]'), ' 0\n 1\n 2');
  await run(['rm', '-g', '1']);
  const batch = JSON.stringify(['line\nbreak\r\n', {description: 'last'}]);
  const tasks = JSON.parse(await run([...args, '-j', '--author', 'CODEX', batch]));
  assert.deepEqual(tasks.map((task: {id: string}) => task.id), ['1', '3']);
  assert.equal(tasks[0].description, 'line\nbreak');
  assert.equal(tasks[1].author, 'CODEX');
  for (const task of tasks) {
    assert.deepEqual(task, JSON.parse(await run(['show', '-gj', task.id])));
  }
  assert.equal(await run(['count']), '0');
  assert.equal(await run([...args, '-j'], '[]'), '[]');
  assert.equal(JSON.parse(await run([...args, '-j'], '["one"]')).length, 1);
  assert.equal(await run([...args, '-q'], '["silent"]'), '');
  assert.equal(await run(['add'], batch), ' 0');
  assert.equal(JSON.parse(await run(['show', '-j', '0'])).description, batch);
});

test('invalid batches and failed inserts leave no tasks or revisions', async t => {
  await fixture(t);
  const args = ['add', '--batch', '-j'];
  await assert.rejects(run(args, '['), SyntaxError);
  await assert.rejects(run(args, '{}'), /array/u);
  for (const bad of [null, 1, ' ', {}, {description: 'text', id: 0}]) {
    await assert.rejects(run(args, JSON.stringify(['first', bad])), /item 2/u);
  }
  using db = await openTaskDatabase();
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON tasks WHEN new.id = 1 BEGIN
    SELECT RAISE(ABORT, 'second insert failed');
  END;`);
  await assert.rejects(run(args, '["first","second"]'), /second insert failed/u);
  assert.equal(await run(['count']), '0');
  assert.equal(await run(['revision']), '0');
  assert.equal(await run(['find', 'first']), '');
});

test('missing writer identity stays null in JSON and displays as a dash', async t => {
  const {setEnv} = await fixture(t);
  setEnv('USER');
  setEnv('T_AUTHOR');
  assert.equal(JSON.parse(await run(['add', '-j', 'anonymous'])).author, null);
  assert.equal(JSON.parse(await run(['changes', '-j'])).actor, null);
  assert.match(await run(['ls', '-l']), / {2}- {2}anonymous$/u);
  assert.match(await run(['changes', '-l']), / {2}- {2}anonymous$/u);
});

test('changes and watch wait for slow output without dropping records', {timeout: 3000}, async t => {
  await fixture(t);
  await run(['add', '--batch', '["first","second"]']);
  for (const command of ['changes', 'watch']) {
    const controller = new AbortController();
    const records: string[] = [];
    const stdout = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback): void {
        setImmediate(() => {
          records.push(chunk.toString());
          callback();
          if (records.length === 2) {
            controller.abort();
          }
        });
      },
    });
    const signal = AbortSignal.any([t.signal, controller.signal]);
    const program = createProgram({stdout, signal});
    await program.parseAsync([command, '--since', '0'], {from: 'user'});
    assert.deepEqual(records, [' 0  ad  first\n', ' 1  ad  second\n']);
  }
});

test('CLI reports a non-Error rejection from stdin without writing a task', async t => {
  const {dir} = await fixture(t);
  const preload = path.join(dir, 'stdin.mjs');
  await writeFile(preload, `
    process.stdin[Symbol.asyncIterator] = async function* () {
      yield 'partial task';
      throw 'input interrupted';
    };
  `);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'lib/cli.js', 'add'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /input interrupted/u);
  assert.equal(await run(['count']), '0');
});

test('prune previews all scopes and rejects expired cursors', {timeout: 3000}, async t => {
  await fixture(t);
  await run(['add', '-g', 'old']);
  await run(['add', 'current']);
  using db = await openTaskDatabase();
  db.exec("UPDATE task_changes SET changed = '2000-01-01T00:00:00.000Z' WHERE revision = 1");
  for (const value of ['-1', '0.5', 'x', '9999999999']) {
    await assert.rejects(run(['prune', '--days', value]), /retention days/u);
  }
  assert.equal(await run(['prune', '--dry-run']), '1');
  assert.equal(await run(['prune', '--days', '0', '--dry-run']), '2');
  assert.equal(await run(['prune', '--days', '7']), '1');
  assert.equal(await run(['prune']), '0');
  assert.equal(await run(['changes', '-a']), ' 0  ad  current');
  assert.equal(await run(['changes', '--since', '1']), ' 0  ad  current');
  for (const command of ['changes', 'watch']) {
    const args = [path.resolve('lib/cli.js'), command, '--since', '0'];
    const result = spawnSync(process.execPath, args, {encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /expired \(minimum 1\). Resync with t watch --initial/u);
  }
  assert.equal(await run(['watch', '-g', '--initial', '--timeout', '100']), ' 0  ad  old');
  assert.equal(await run(['count', '-a']), '2');
});

test('terminal lists wrap single-line text under the description', async t => {
  await fixture(t);
  await run(['add', 'one two three four five']);
  await run(['add', 'abcdefghijklm']);
  await run(['add', 'one two three four\nsecond']);
  let columns = 14;
  async function render(...args: string[]): Promise<string> {
    const stdout = Object.assign(new PassThrough(), {isTTY: true, columns});
    let output = '';
    stdout.on('data', chunk => {
      output += chunk;
    });
    await createProgram({stdout}).parseAsync(args, {from: 'user'});
    return stripVTControlCharacters(output);
  }
  const expected = ' 0  one two\n    three four\n    five\n 1  abcdefghij\n    klm\n 2  one two three four …\n';
  assert.equal(await render('ls'), expected);
  assert.equal(await render('ls', '-m'), `${await run(['ls', '-m'])}\n`);
  assert.equal(await render(), expected);
  assert.equal(await render('list'), expected);
  assert.equal(await render('find', 'five'), ' 0  one two three four five\n');
  columns = 4;
  assert.equal(await render('ls'), `${await run(['ls'])}\n`);
  columns = 80;
  assert.equal(await render('ls'), `${await run(['ls'])}\n`);
});

test('long list indentation uses display cells for colors, scope and author', async t => {
  const {setEnv} = await fixture(t);
  setEnv('NO_COLOR');
  setEnv('NODE_DISABLE_COLORS');
  setEnv('FORCE_COLOR', '1');
  setEnv('TZ', 'Asia/Kathmandu');
  await run(['add', '-g', '--author', '漢', 'one two three four']);
  const prefix = (await run(['ls', '-al'])).split('one two')[0] ?? '';
  const indent = prefix.length + 1;
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: indent + 10,
  });
  await createProgram({stdout}).parseAsync(['ls', '-al'], {from: 'user'});
  const output = stdout.read().toString();
  assert.ok(output.includes('\x1B['));
  const suffix = `漢  one two\n${' '.repeat(indent)}three four\n`;
  assert.ok(output.endsWith(suffix), output);
});
