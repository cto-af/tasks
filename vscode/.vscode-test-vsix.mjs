import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import config from './.vscode-test.mjs';

const archive = process.env.TASKS_VSIX;
if (!archive) {
  throw new Error('Set TASKS_VSIX to the VSIX built by npm run package.');
}

// Use the test workspace's temporary parent, outside the pnpm workspace.
const [test] = config.tests;
const dir = path.dirname(test.workspaceFolder);
await promisify(execFile)('unzip', ['-q', path.resolve(archive), '-d', dir]);
test.extensionDevelopmentPath = path.join(dir, 'extension');
test.env.TASKS_VSIX_ROOT = test.extensionDevelopmentPath;
// Packaging compiles the test driver to out/ before bundling dist/extension.js.
test.files = 'out/test/**/*.test.js';
test.launchArgs.push('--user-data-dir=' + path.join(dir, 'profile'),
  '--extensions-dir=' + path.join(dir, 'extensions'));

export default config;
