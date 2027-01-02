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
import {TaskHistory} from '../undo';
import {Unread} from '../unread';
import {Sidebar} from '../sidebar';

suite('Project lifecycle and assistant handoff', () => {
  let dir: string;
  let folder: vscode.WorkspaceFolder;
  let projects: Projects;
  let row: Row;
  let unread: Unread;

  setup(async () => {
    assert.ok(process.env.T_DATABASE?.includes('tasks-sidebar-'));
    dir = await mkdtemp(path.join(tmpdir(), 'tasks-project-'));
    folder = {index: 0, name: 'local', uri: vscode.Uri.file(dir)};
    unread = new Unread({
      keys: () => [],
      get: () => assert.fail('Unexpected read of saved state'),
      update: async () => {},
    }, () => {});
    projects = new Projects();
    await projects.reload([folder]);
    const project = projects.folders[0];
    row = {project, task: project.list.add('check handoff')};
  });

  teardown(async () => {
    unread.dispose();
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

  test('report an invalid database path and recover on refresh', async () => {
    const file = process.env.T_DATABASE!;
    try {
      process.env.T_DATABASE = dir;
      await projects.reload([folder]);
      assert.match(projects.status!, /Cannot open tasks: .*Try Refresh/);
      assert.equal(projects.folders.length, 0);
    } finally {
      process.env.T_DATABASE = file;
    }
    await projects.reload([folder]);
    assert.equal(projects.status, undefined);
    assert.equal(projects.folders[0].items[0].task.uuid, row.task.uuid);
  });

  test('report failed snapshot recovery and reload the missing changes', async () => {
    const writer = await Tasks.open({file: process.env.T_DATABASE!});
    const refresh = projects.refresh;
    try {
      projects.refresh = () => { throw new Error('snapshot unavailable'); };
      row.project.list.add('before recovery');
      writer.prune({days: 0});
      for (let i = 0; i < 100 && !projects.status; i++) {
        await delay(30);
      }
      assert.match(projects.status!, /Watch stopped for local: .*snapshot unavailable.*Try Refresh/);
    } finally {
      projects.refresh = refresh;
      writer.close();
    }
    await projects.reload([folder]);
    assert.equal(projects.status, undefined);
    assert.equal(projects.folders[0].items.length, 2);
  });

  test('reject a search result invalidated while refreshing the list', () => {
    const subscription = projects.onDidChange(() => {
      subscription.dispose();
      row.project.list.remove(row.task);
      projects.refresh(row.project);
    });
    assert.throws(() => projects.currentRow(row), /Search again/);
  });

  test('disposing a replaced sidebar leaves the current panel connected', () => {
    const sidebar = new Sidebar(folder.uri, projects, unread, error => assert.fail(String(error)));
    const panel = () => {
      const close = new vscode.EventEmitter<void>();
      const visibility = new vscode.EventEmitter<void>();
      const messages = new vscode.EventEmitter<unknown>();
      sidebar.resolveWebviewView({
        visible: true,
        onDidDispose: close.event,
        onDidChangeVisibility: visibility.event,
        webview: {asWebviewUri: (uri: vscode.Uri) => uri, onDidReceiveMessage: messages.event},
      } as vscode.WebviewView);
      return {close, visibility, messages};
    };
    const first = panel();
    const second = panel();
    let changes = 0;
    const listener = projects.onDidChange(() => changes++);
    first.close.fire();
    first.visibility.fire();
    first.messages.fire({action: 'ready'});
    assert.equal(changes, 0);
    assert.ok(sidebar.visible);
    second.messages.fire({action: 'ready'});
    assert.equal(changes, 1);
    second.close.fire();
    assert.equal(sidebar.visible, false);
    assert.equal(changes, 2);
    listener.dispose();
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
    assert.equal(currentPrompt(projects, row), `implement task 0 (version ${row.task.version}) in ${JSON.stringify(row.project.list.cwd)}`);
  });

  test('only the most recent 100 additions can be undone', () => {
    const history = new TaskHistory(projects, unread);
    const list = row.project.list;
    history.record({after: row.task});
    const tasks = list.addMany(Array.from({length: 100}, (_, i) => 'addition ' + i));
    for (const after of tasks) {
      history.record({after});
    }
    for (let i = 0; i < 101; ++i) {
      history.undo();
    }
    assert.deepEqual(list.list(), [row.task]);
  });

  test('undo discards a closed folder entry without losing earlier changes', async () => {
    const other = {name: 'other', index: 1, uri: vscode.Uri.joinPath(folder.uri, 'other')};
    await mkdir(other.uri.fsPath);
    await projects.reload([folder, other]);
    const history = new TaskHistory(projects, unread);
    history.record({after: row.task});
    const task = projects.folders[1].list.add('closed folder');
    history.record({after: task});
    await projects.reload([folder]);
    assert.throws(() => history.undo(), /folder is no longer open/);
    history.undo();
    await projects.reload([folder, other]);
    assert.equal(projects.folders[0].list.count(), 0);
    assert.equal(projects.folders[1].list.get(task.id).uuid, task.uuid);
  });

  test('discover a local GitHub remote with a nested workspace prefix', async () => {
    const git = (...args: string[]) => promisify(execFile)('git', args, {cwd: dir});
    await git('init', '-q');
    assert.equal(await repository(folder.uri), undefined);
    await git('remote', 'add', 'origin', 'https://github.com/example/project.git');
    const uri = vscode.Uri.joinPath(folder.uri, 'nested');
    await mkdir(uri.fsPath);
    assert.deepEqual(await repository(uri), {slug: 'example/project', prefix: 'nested/'});
    await projects.reload([{...folder, uri}]);
    for (let i = 0; i < 100 && !projects.folders[0].github; i++) {
      await delay(30);
    }
    assert.deepEqual(projects.folders[0].github, {slug: 'example/project', prefix: 'nested/'});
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
    assert.deepEqual(codex.calls, [`implement task 0 (version ${row.task.version})`]);
    const copilot = assistant('github.copilot-chat');
    await sendTask(projects, row, copilot.host);
    assert.deepEqual(copilot.calls, [['workbench.action.chat.open', {
      query: `implement task 0 (version ${row.task.version})`, isPartialQuery: true,
    }]]);
    const claude = assistant('anthropic.claude-code');
    await sendTask(projects, row, claude.host);
    assert.deepEqual(claude.calls, ['anthropic.claude-code',
      ["If Claude Code didn't fill in the prompt, you can copy it instead.", `implement task 0 (version ${row.task.version})`]]);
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
    ].map(message => [message, `implement task 0 (version ${row.task.version})`]));
  });

  test('a delayed assistant draft identifies the original version even after ID reuse', async () => {
    const {calls, host} = assistant('openai.chatgpt');
    await sendTask(projects, row, host);
    const match = /^implement task (\w+) \(version (\w+)\)$/.exec(String(calls[0]));
    assert.ok(match);
    const [, id, version] = match;
    const {list} = row.project;
    const read = () => list.get(id, {ifVersion: version});
    assert.equal(read().uuid, row.task.uuid);
    const edited = list.edit(row.task, 'updated after drafting');
    assert.throws(read, {name: 'VersionConflictError'});
    list.remove(edited);
    const replacement = list.add(row.task.description);
    assert.equal(replacement.id, id);
    assert.throws(read, {name: 'VersionConflictError'});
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
