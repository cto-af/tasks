import {defineConfig} from '@vscode/test-cli';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'tasks-sidebar-'));
const project = path.join(dir, 'project');
mkdirSync(project);
process.on('exit', () => rmSync(dir, {recursive: true, force: true}));

export default defineConfig({
    coverage: {
        include: ['**/vscode/dist/*.js'],
        reporter: ['text', 'lcov'],
    },
    tests: [{
        files: 'dist/test/**/*.test.js',
        workspaceFolder: project,
        env: {T_DATABASE: path.join(dir, 'tasks.db')},
        useInstallation: process.env.VSCODE_EXECUTABLE_PATH ?
            {fromPath: process.env.VSCODE_EXECUTABLE_PATH} : undefined,
        launchArgs: ['--disable-extensions', '--disable-workspace-trust'],
        mocha: {timeout: 15000},
    }],
});
