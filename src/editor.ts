import type {Readable, Writable} from 'node:stream';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';

interface EditorStreams {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

// Split quoted arguments without expanding variables or shell operators.
function editorCommand(): {editor: string; args: string[]} {
  const command = process.env.EDITOR || process.env.VISUAL || 'vi';
  const words: string[] = [];
  let quote = '';
  let word: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const char = command.charAt(i);
    const next = command.charAt(i + 1);
    if (!quote && /\s/u.test(char)) {
      if (word !== undefined) {
        words.push(word);
        word = undefined;
      }
      continue;
    }
    word ??= '';
    if (char === quote) {
      quote = '';
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
    } else if (char === '\\' && quote !== "'" &&
      (next === '"' || (!quote && /[\s']/u.test(next)))) {
      word += next;
      i++;
    } else {
      word += char;
    }
  }
  if (quote) {
    throw new Error('Unclosed quote in editor command');
  }
  if (word !== undefined) {
    words.push(word);
  }
  const [editor, ...args] = words;
  if (!editor) {
    throw new Error('Empty editor command');
  }
  return {editor, args};
}

/**
 * Open the configured editor on a temporary task file.
 *
 * @param text Initial file contents.
 * @param streams Streams for the editor process.
 * @returns The saved text.
 * @throws If the editor command is invalid or the editor fails.
 */
export async function openEditor(
  text: string,
  streams: EditorStreams
): Promise<string> {
  const {stdin, stdout, stderr} = streams;
  const dir = await mkdtemp(path.join(tmpdir(), 'tasks-'));
  const file = path.join(dir, 'task.txt');
  try {
    await writeFile(file, text);
    const {editor, args} = editorCommand();
    const child = spawn(editor, [...args, file], {
      stdio: [
        stdin === process.stdin ? 'inherit' : 'pipe',
        stdout === process.stdout ? 'inherit' : 'pipe',
        stderr === process.stderr ? 'inherit' : 'pipe',
      ],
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
