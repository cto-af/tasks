import {PassThrough, Readable} from 'node:stream';
import {mkdtemp, readdir, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fixture} from './fixture.ts';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';

const url = pathToFileURL(path.resolve('lib/editor.js'));
const {openEditor}: typeof import('../lib/editor.js') = await import(url.href);

test('invalid editor commands leave no temporary files', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('TMPDIR', dir);
  setEnv('TEMP', dir);
  setEnv('EDITOR', '"unfinished');
  await assert.rejects(openEditor('', process), /Unclosed quote/u);
  setEnv('EDITOR', '  ');
  await assert.rejects(openEditor('', process), /Empty editor/u);
  assert.deepEqual(await readdir(dir), []);
});

test('editor passes literal arguments and cleans up on success and failure', async t => {
  const {dir, setEnv} = await fixture(t);
  const tmp = await mkdtemp(path.join(dir, 'temp with spaces '));
  setEnv('TMPDIR', tmp);
  setEnv('TEMP', tmp);
  const editor = path.join(dir, 'test editor.mjs');
  await writeFile(editor, `
    import assert from 'node:assert/strict';
    import {readFile, writeFile} from 'node:fs/promises';
    import {text} from 'node:stream/consumers';
    assert.deepEqual(process.argv.slice(2, -1),
      ['--wait', 'two words', '$HOME', 'a b', '']);
    const file = process.argv.at(-1);
    process.stdout.write(await readFile(file));
    await writeFile(file, await text(process.stdin));
    process.stderr.write('diagnostic');
    process.exitCode = Number(process.env.EXIT_CODE);
  `);
  setEnv('EDITOR', `"${process.execPath}" "${editor}" --wait 'two words' "$HOME" a\\ b ""`);
  for (const code of ['0', '1']) {
    setEnv('EXIT_CODE', code);
    const stdin = Readable.from(['replacement']);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const result = openEditor('original', {stdin, stdout, stderr});
    if (code === '0') {
      assert.equal(await result, 'replacement');
    } else {
      await assert.rejects(result, /Editor failed \(1\)/u);
    }
    assert.equal(stdout.read().toString(), 'original');
    assert.equal(stderr.read().toString(), 'diagnostic');
    assert.deepEqual(await readdir(tmp), []);
  }
});

test('editor falls back to vi when neither editor variable is set', async t => {
  const {dir, setEnv} = await fixture(t);
  setEnv('EDITOR');
  setEnv('VISUAL');
  setEnv('PATH', dir);
  await assert.rejects(openEditor('original', process), {code: 'ENOENT', path: 'vi'});
});
