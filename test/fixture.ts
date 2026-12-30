import {mkdtemp, rm} from 'node:fs/promises';
import type {TestContext} from 'node:test';
import path from 'node:path';
import {tmpdir} from 'node:os';

/**
 * Isolate temporary files and restore environment changes after the test.
 *
 * @param t Current test context.
 * @returns Temporary paths and an environment setter.
 */
export async function fixture(t: TestContext): Promise<{
  dir: string;
  file: string;
  setEnv(key: string, value?: string): void;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'tasks-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const original = new Map<string, string | undefined>();
  function setEnv(key: string, value?: string): void {
    if (!original.has(key)) {
      original.set(key, process.env[key]);
    }
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, value] of original) {
      setEnv(key, value);
    }
  });
  const file = path.join(dir, 'db');
  setEnv('T_DATABASE', file);
  return {dir, file, setEnv};
}
