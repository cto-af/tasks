import * as assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {promisify} from 'node:util';
import * as vscode from 'vscode';
import {Tasks} from '@cto.af/tasks';
import {setTimeout as delay} from 'node:timers/promises';
import {Projects, type Row} from '../projects';
import {currentPrompt, sendTask} from '../handoff';
import {openSource} from '../source';
import {repository} from '../github';

suite('Project lifecycle and assistant handoff', () => {
    let dir: string;
    let folder: vscode.WorkspaceFolder;
    let projects: Projects;
    let row: Row;

    setup(async () => {
        assert.ok(process.env.T_DATABASE?.includes('tasks-sidebar-'));
        dir = await mkdtemp(path.join(tmpdir(), 'tasks-project-'));
        folder = {index: 0, name: 'local', uri: vscode.Uri.file(dir)};
        projects = new Projects();
        await projects.reload([folder]);
        const project = projects.folders[0];
        row = {project, task: project.list.add('check handoff')};
    });

    teardown(async () => {
        projects.dispose();
        await rm(dir, {recursive: true, force: true});
    });

    test('refresh a search result before the watcher sees it and reject closed projects', async () => {
        const current = projects.currentRow(row);
        assert.equal(current, row.project.items[0]);
        assert.equal(await projects.chooseProject(row.project), row.project);
        await projects.reload([]);
        assert.throws(() => projects.currentRow(row), /no longer open/);
        await assert.rejects(projects.chooseProject(), /Open a project folder/);
    });

    test('a superseded reload cannot restore folders after the workspace closes', async () => {
        const loading = projects.reload([folder]);
        await projects.reload([]);
        await loading;
        assert.equal(projects.folders.length, 0);
        assert.match(projects.status!, /Open a folder/);
    });

    test('recover a pruned watch cursor and keep receiving edits', async () => {
        const writer = await Tasks.open({file: process.env.T_DATABASE!});
        try {
            const list = await writer.directory(dir);
            const task = list.add('before pruning');
            writer.prune({days: 0});
            const waitForVersion = async (version: string) => {
                for (let i = 0; i < 100; i++) {
                    if (row.project.items.some(item => item.task.version === version)) {
                        return;
                    }
                    await delay(30);
                }
                assert.fail(projects.status ?? 'Watch did not refresh');
            };
            await waitForVersion(task.version);
            await waitForVersion(list.edit(task, 'after pruning').version);
            assert.equal(projects.status, undefined);
        } finally {
            writer.close();
        }
    });

    test('deduplicate roots and keep valid tasks when another folder disappears', async () => {
        const missing = {name: 'missing', index: 2, uri: vscode.Uri.joinPath(folder.uri, 'missing')};
        await projects.reload([folder, {...folder, index: 1}, missing]);
        assert.match(projects.status!, /Cannot load missing/);
        assert.equal(projects.folders.length, 1);
        assert.equal(projects.resolve(row.project).items[0].task.uuid, row.task.uuid);
        await mkdir(missing.uri.fsPath);
        await projects.reload([folder, missing]);
        assert.equal(projects.status, undefined);
        assert.equal(currentPrompt(projects, row), 'implement task 0 in ' + JSON.stringify(row.project.list.cwd));
    });

    test('discover a local GitHub remote with a nested workspace prefix', async () => {
        const git = (...args: string[]) => promisify(execFile)('git', args, {cwd: dir});
        await git('init', '-q');
        assert.equal(await repository(folder.uri), undefined);
        await git('remote', 'add', 'origin', 'https://github.com/example/project.git');
        const uri = vscode.Uri.joinPath(folder.uri, 'nested');
        await mkdir(uri.fsPath);
        assert.deepEqual(await repository(uri), {slug: 'example/project', prefix: 'nested/'});
    });

    test('reject directories and links escaping the workspace', async () => {
        await assert.rejects(openSource(folder, '[Source](.#L1)'), /Not a source file/);
        await symlink(path.dirname(dir), path.join(dir, 'outside'), 'junction');
        await assert.rejects(openSource(folder, '[Source](outside#L1)'), /outside the task/);
    });

    function assistant(id: string) {
        const calls: unknown[] = [];
        const host: NonNullable<Parameters<typeof sendTask>[2]> = {
            active: candidate => candidate === id,
            pick: async () => undefined,
            copy: async (message, prompt) => { calls.push([message, prompt()]); },
            draft: async prompt => { calls.push(prompt); },
            open: async uri => { calls.push(uri.authority); return true; },
            run: async (command, options) => { calls.push([command, options]); },
        };
        return {host, calls};
    }

    test('route drafts to the active assistant without submitting them', async () => {
        const codex = assistant('openai.chatgpt');
        await sendTask(projects, row, codex.host);
        assert.deepEqual(codex.calls, ['implement task 0']);
        const copilot = assistant('github.copilot-chat');
        await sendTask(projects, row, copilot.host);
        assert.deepEqual(copilot.calls, [['workbench.action.chat.open', {
            query: 'implement task 0', isPartialQuery: true,
        }]]);
        const claude = assistant('anthropic.claude-code');
        await sendTask(projects, row, claude.host);
        assert.deepEqual(claude.calls, ['anthropic.claude-code',
            ["If Claude Code didn't fill in the prompt, you can copy it instead.", 'implement task 0']]);
    });

    test('offer a copy when no assistant is running, disconnects, or fails to open', async () => {
        const {calls, host} = assistant('');
        await sendTask(projects, row, host);
        let checks = 0;
        host.active = id => id === 'openai.chatgpt' && ++checks === 1;
        await sendTask(projects, row, host);
        host.active = id => id === 'anthropic.claude-code';
        host.open = async () => false;
        await sendTask(projects, row, host);
        host.active = id => id === 'github.copilot-chat';
        host.run = async () => { throw new Error('command unavailable'); };
        await sendTask(projects, row, host);
        assert.deepEqual(calls, [
            'No supported assistant is running in this VS Code window.',
            'Codex is no longer running in this window.',
            'Could not open Claude Code.',
            'Could not open GitHub Copilot.',
        ].map(message => [message, 'implement task 0']));
    });

    test('cancel the picker and reject an ID reused before sending', async () => {
        const {calls, host} = assistant('openai.chatgpt');
        await sendTask(projects, row, {...host, active: () => true});
        row.project.list.remove(row.task);
        row.project.list.add('replacement');
        await assert.rejects(sendTask(projects, row, host), {name: 'VersionConflictError'});
        assert.deepEqual(calls, []);
    });
});
