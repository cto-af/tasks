import * as assert from 'node:assert/strict';
import {mkdir, realpath, stat} from 'node:fs/promises';
import * as path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import * as vscode from 'vscode';
import {createIssue, githubRemote, hasGh, issueText, IssueConverter, type IssueHost} from '../github';
import {findTask} from '../find';
import {TaskEditors} from '../editor';
import {openSource, sourceLocation} from '../source';
import {Tasks} from '@cto.af/tasks';
import {activeAgents, chooseAssistant, currentPrompt, destination, offerCopy, pasteCodexDraft} from '../handoff';
import type {Projects, Row} from '../projects';
import type {Sidebar} from '../sidebar';

function hasTab(document: vscode.TextDocument): boolean {
  return vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
    tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === document.uri.toString()));
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100; ++i) {
    if (condition()) {
      return;
    }
    await delay(50);
  }
  assert.fail('Timed out waiting for the sidebar');
}

suite('Project Tasks', () => {
  let projects: Projects;
  let view: Sidebar;
  let setFocus: (focused: boolean) => void;
  let owner: Tasks;
  let root: vscode.WorkspaceFolder;
  const rows = () => projects.folders[0]?.items ?? [];
  const tasks = () => view.folder(projects.folders[0]).tasks;
  const execute = (action: string, ...args: unknown[]) =>
    vscode.commands.executeCommand('cto-af-tasks-extension.' + action, ...args);

  suiteSetup(async () => {
    assert.ok(process.env.T_DATABASE?.includes('tasks-sidebar-'));
    root = vscode.workspace.workspaceFolders![0];
    owner = await Tasks.open();
    const extension = vscode.extensions.getExtension<{
      projects: Projects;
      view: Sidebar;
      setFocus: typeof setFocus;
    }>('cto-af.cto-af-tasks');
    assert.ok(extension);
    if (process.env.TASKS_VSIX_ROOT) {
      const dir = await realpath(process.env.TASKS_VSIX_ROOT);
      assert.equal(await realpath(extension.extensionPath), dir);
      for (const file of [extension.packageJSON.main, extension.packageJSON.icon,
        'media/tasks.svg', 'media/sidebar.js', 'media/sidebar.css']) {
        const asset = await stat(path.join(dir, file));
        assert.ok(asset.isFile() && asset.size > 0, `Missing VSIX asset: ${file}`);
      }
    }
    ({projects, view, setFocus} = await extension.activate());
    await vscode.commands.executeCommand('ctoAfTasks.list.focus');
  });

  suiteTeardown(() => owner?.close());

  test('the sidebar + button and global shortcut share the Add Task command', async () => {
    const extension = vscode.extensions.getExtension('cto-af.cto-af-tasks')!;
    const {commands, menus, keybindings} = extension.packageJSON.contributes;
    const add = commands.find((item: {icon: string}) => item.icon === '$(add)');
    assert.equal(add.command, 'cto-af-tasks-extension.add');
    assert.ok(menus['view/title'].some((item: {command: string}) => item.command === add.command));
    assert.deepEqual(keybindings.find((item: {command: string}) => item.command === add.command), {
      command: add.command, key: 'shift+alt+t', mac: 'ctrl+cmd+t',
    });
    await vscode.commands.executeCommand('workbench.view.explorer');
    await waitFor(() => !view.visible);
    await execute('add');
    assert.equal(vscode.window.activeTextEditor?.document.uri.scheme, 'cto-af-task');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await vscode.commands.executeCommand('ctoAfTasks.list.focus');
  });

  test('Escape uses the normal close command only in focused task editors', async () => {
    const extension = vscode.extensions.getExtension('cto-af.cto-af-tasks')!;
    const binding = extension.packageJSON.contributes.keybindings.find(
      (item: {key: string}) => item.key === 'escape');
    assert.equal(binding.command, 'workbench.action.closeActiveEditor');
    await execute('add');
    const draft = vscode.window.activeTextEditor!.document;
    const conditions = binding.when.split(' && ');
    assert.ok(conditions.includes('editorTextFocus'));
    assert.ok(conditions.includes('resourceScheme == ' + draft.uri.scheme));
    assert.ok(conditions.includes('!suggestWidgetVisible'));
    assert.ok(conditions.includes('!findWidgetVisible'));
    await vscode.commands.executeCommand(binding.command);
    await waitFor(() => !hasTab(draft));
  });

  test('keep task IDs separate from multiline sidebar text', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const tasks = list.addMany(Array.from({length: 37}, () => '10 items\nDetails'));
    try {
      await execute('refresh');
      const item = view.folder(projects.folders[0]).tasks[36];
      assert.equal(item.id, '10');
      assert.equal(item.text, '10 items\nDetails');
    } finally {
      list.removeMany(tasks);
      await execute('refresh');
    }
  });

  test('undo and redo completion, saved edit and addition across refresh and ID reuse', async () => {
    const list = await owner.directory(root.uri.fsPath);
    await execute('add');
    const draft = vscode.window.activeTextEditor!;
    await draft.edit(edit => edit.insert(new vscode.Position(0, 0), 'Original'));
    assert.ok(await draft.document.save());
    await waitFor(() => !hasTab(draft.document));
    const original = list.get('0');
    await execute('edit', rows()[0]);
    const editor = vscode.window.activeTextEditor!;
    await editor.edit(edit => edit.insert(new vscode.Position(0, 8), '!'));
    assert.ok(await editor.document.save());
    await waitFor(() => !hasTab(editor.document));
    await view.receive({action: 'done', ...tasks()[0]});
    assert.equal(list.count(), 0);
    const replacement = list.add('replacement');
    await execute('refresh');
    await execute('undo');
    assert.equal(list.get('1').uuid, original.uuid);
    assert.equal(list.get('1').description, 'Original!');
    await execute('undo');
    assert.equal(list.get('1').description, 'Original');
    await execute('undo');
    assert.equal(list.count(), 1);
    for (let cycle = 0; cycle < 2; cycle++) {
      await execute('redo');
      assert.equal(list.get('1').uuid, original.uuid);
      assert.equal(list.get('1').description, 'Original');
      await execute('redo');
      assert.equal(list.get('1').description, 'Original!');
      await execute('redo');
      assert.equal(list.count(), 1);
      await execute('undo');
      await execute('undo');
      await execute('undo');
      assert.equal(list.count(), 1);
    }
    assert.deepEqual(list.get('0'), replacement);
    list.remove(replacement);
    await execute('refresh');
  });

  test('a new completion clears redo history', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const [first, second] = list.addMany(['first', 'second']);
    await execute('refresh');
    await execute('done', rows()[0]);
    await execute('undo');
    await execute('done', rows().find(row => row.task.uuid === second.uuid));
    await execute('redo');
    assert.equal(list.get(first.id).uuid, first.uuid);
    assert.equal(list.count(), 1);
    list.remove(first.id);
    await execute('refresh');
  });

  test('redo cannot complete an externally edited task or a replacement', async () => {
    const list = await owner.directory(root.uri.fsPath);
    for (const replace of [false, true]) {
      const task = list.add('original');
      await execute('refresh');
      await execute('done', rows()[0]);
      await execute('undo');
      if (replace) {
        list.remove(task.id);
      }
      const current = replace ? list.add('replacement') : list.edit(task.id, 'external');
      await execute('redo');
      assert.deepEqual(list.get(task.id), current);
      list.remove(current);
    }
    await execute('refresh');
  });

  test('undo never overwrites an intervening external edit', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const original = list.add('original');
    await execute('refresh');
    await execute('edit', rows()[0]);
    const editor = vscode.window.activeTextEditor!;
    await editor.edit(edit => edit.insert(new vscode.Position(0, 8), '!'));
    assert.ok(await editor.document.save());
    await waitFor(() => !hasTab(editor.document));
    const changed = list.edit(original.id, 'external');
    await execute('undo');
    assert.deepEqual(list.get(original.id), changed);
    list.remove(changed);
    await execute('refresh');
  });

  test('closeOnSave applies to new and existing tasks at save time', async () => {
    const config = vscode.workspace.getConfiguration('ctoAfTasks');
    const target = vscode.ConfigurationTarget.Workspace;
    const previous = config.inspect<boolean>('closeOnSave')?.workspaceValue;
    const list = await owner.directory(root.uri.fsPath);
    try {
      await execute('add');
      const draft = vscode.window.activeTextEditor!;
      await config.update('closeOnSave', false, target);
      await draft.edit(edit => edit.insert(new vscode.Position(0, 0), 'First'));
      assert.ok(await draft.document.save());
      assert.equal(list.get('0').description, 'First');
      assert.ok(hasTab(draft.document));
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

      await execute('edit', rows()[0]);
      const editor = vscode.window.activeTextEditor!;
      await editor.edit(edit => edit.insert(new vscode.Position(0, 5), '!'));
      assert.ok(await editor.document.save());
      assert.equal(list.get('0').description, 'First!');
      assert.ok(hasTab(editor.document));

      await config.update('closeOnSave', true, target);
      await editor.edit(edit => edit.insert(new vscode.Position(0, 6), '!'));
      assert.ok(await editor.document.save());
      await waitFor(() => !hasTab(editor.document));
      assert.equal(list.get('0').description, 'First!!');
    } finally {
      await config.update('closeOnSave', previous, target);
      list.remove('0');
      await execute('refresh');
    }
  });

  test('save a draft after changing language mode and release it on close', async () => {
    const list = await owner.directory(root.uri.fsPath);
    await execute('add');
    const editor = vscode.window.activeTextEditor!;
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'Keep this draft'));
    const doc = await vscode.languages.setTextDocumentLanguage(editor.document, 'plaintext');
    assert.equal(doc.getText(), 'Keep this draft');
    assert.equal((await vscode.workspace.fs.stat(doc.uri)).type, vscode.FileType.File);
    assert.ok(await doc.save());
    await waitFor(() => !hasTab(doc));
    await assert.rejects(async () => vscode.workspace.fs.stat(doc.uri), {code: 'FileNotFound'});
    assert.equal(list.get('0').description, 'Keep this draft');
    await execute('done', rows()[0]);
  });

  test('keep a task draft until the last split tab closes', async () => {
    await execute('add');
    const doc = vscode.window.activeTextEditor!.document;
    await vscode.window.showTextDocument(doc, {viewColumn: vscode.ViewColumn.Beside, preview: false});
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    assert.ok(hasTab(doc));
    assert.equal((await vscode.workspace.fs.stat(doc.uri)).type, vscode.FileType.File);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor(() => !hasTab(doc));
    await assert.rejects(async () => vscode.workspace.fs.stat(doc.uri), {code: 'FileNotFound'});
  });

  test('save a multiline task, edit it, and complete it', async () => {
    await execute('add');
    const editor = vscode.window.activeTextEditor!;
    assert.equal(editor.document.languageId, 'markdown');
    assert.equal(editor.document.uri.scheme, 'cto-af-task');
    await editor.edit(change => change.insert(new vscode.Position(0, 0), 'First\nSecond'));
    assert.ok(await editor.document.save());
    const list = await owner.directory(root.uri.fsPath);
    assert.equal(list.get('0').description, 'First\nSecond');
    assert.equal(tasks()[0].id, list.get('0').id);
    await waitFor(() => !hasTab(editor.document));
    await execute('edit', rows()[0]);
    const edit = vscode.window.activeTextEditor!;
    assert.equal(edit.document.languageId, 'markdown');
    assert.equal(edit.document.getText(), 'First\nSecond');
    await execute('refresh');
    await edit.edit(change => change.insert(new vscode.Position(1, 6), '!'));
    assert.ok(await edit.document.save());
    assert.equal(list.get('0').description, 'First\nSecond!');
    await waitFor(() => !hasTab(edit.document));
    await view.receive({action: 'done', ...tasks()[0]});
    assert.equal(list.count(), 0);
    assert.equal(rows().length, 0);
  });

  test('reject empty selections and files whose task folder closed', async () => {
    const file = vscode.Uri.joinPath(root.uri, 'blank.txt');
    await vscode.workspace.fs.writeFile(file, Buffer.from('   \ntext'));
    const source = await vscode.window.showTextDocument(file);
    const editors = new TaskEditors(projects, () => assert.fail('Unexpected save'));
    try {
      source.selection = new vscode.Selection(0, 0, 0, 0);
      await assert.rejects(editors.fromSource('selection'), /Select text/);
      source.selection = new vscode.Selection(0, 0, 0, 3);
      await assert.rejects(editors.fromSource('selection'), /nonblank/);
      await projects.reload([]);
      await assert.rejects(editors.fromSource('cursor'), /workspace folder/);
      assert.equal(vscode.window.activeTextEditor?.document, source.document);
    } finally {
      editors.dispose();
      await projects.reload([root]);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
  });

  test('task documents reject filesystem operations that could bypass task commands', async () => {
    await view.receive({action: 'add', cwd: projects.folders[0].list.cwd!});
    const uri = vscode.window.activeTextEditor!.document.uri;
    assert.equal(uri.scheme, 'cto-af-task');
    const fs = vscode.workspace.fs;
    const editors = new TaskEditors(projects, () => assert.fail('Unexpected save'));
    try {
      await assert.rejects(editors.fromSource('cursor'), /Open a project file first/);
      for (const operation of [
        () => fs.readDirectory(uri),
        () => fs.delete(uri),
        () => fs.rename(uri, uri.with({path: '/renamed.md'})),
      ]) {
        await assert.rejects(async () => operation(), {code: 'NoPermissions'});
      }
      assert.equal((await fs.readFile(uri)).length, 0);
    } finally {
      editors.dispose();
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
  });

  test('create an editable selection draft scoped to the source workspace folder', async () => {
    const folder = vscode.Uri.joinPath(root.uri, 'src');
    await vscode.workspace.fs.createDirectory(folder);
    const file = vscode.Uri.joinPath(folder, 'example file (#1).ts');
    const original = 'before\n  const a = 1;\n  const b = 2;\nafter';
    await vscode.workspace.fs.writeFile(file, Buffer.from(original));
    const list = await owner.directory(root.uri.fsPath);
    const nested = await owner.directory(folder.fsPath);
    const source = await vscode.window.showTextDocument(file);
    source.selection = new vscode.Selection(3, 0, 1, 0);
    await execute('fromSelection');
    const draft = vscode.window.activeTextEditor!;
    const link = 'src/example%20file%20%28%231%29.ts';
    const expected = `  const a = 1;\n  const b = 2;\n\n[Source](${link}#L2-L3)`;
    assert.equal(draft.document.languageId, 'markdown');
    assert.equal(draft.document.uri.scheme, 'cto-af-task');
    assert.equal(draft.document.getText(), expected);
    assert.ok(draft.document.isDirty);
    assert.equal(list.count(), 0);
    await draft.edit(change => change.insert(new vscode.Position(0, 0), 'Review constants\n'));
    assert.ok(await draft.document.save());
    assert.equal(list.get('0').description, 'Review constants\n' + expected);
    assert.equal(nested.count(), 0);
    assert.equal(source.document.getText(), original);
    await waitFor(() => !hasTab(draft.document) && vscode.window.activeTextEditor?.document === source.document);

    assert.equal(tasks()[0].source, true);
    assert.equal(tasks()[0].text, 'Review constants\n  const a = 1;\n  const b = 2;');
    assert.ok(tasks()[0].tooltip.includes(expected));
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await execute('openSource', rows()[0]);
    const opened = vscode.window.activeTextEditor!;
    assert.equal(opened.document.uri.toString(), file.toString());
    assert.equal(opened.document.getText(opened.selection), '  const a = 1;\n  const b = 2;');

    list.remove('0');
    const again = await vscode.window.showTextDocument(file);
    again.selection = new vscode.Selection(1, 2, 1, 7);
    await execute('fromSelection');
    const single = vscode.window.activeTextEditor!.document;
    assert.ok(await single.save());
    assert.equal(list.get('0').description, `const\n\n[Source](${link}#L2)`);
    assert.equal(tasks()[0].text, 'const');
    assert.ok(tasks()[0].tooltip.includes(single.getText()));
    list.remove('0');
    await waitFor(() => !hasTab(single) && vscode.window.activeTextEditor?.document === source.document);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  test('Add Task Here starts a clean draft above the cursor line link', async () => {
    const file = vscode.Uri.joinPath(root.uri, 'here #1.ts');
    await vscode.workspace.fs.writeFile(file, Buffer.from('first\nsecond\nthird'));
    const source = await vscode.window.showTextDocument(file);
    source.selection = new vscode.Selection(1, 0, 1, 0);
    await execute('addHere');
    const draft = vscode.window.activeTextEditor!;
    const link = '\n\n[Source](here%20%231.ts#L2)';
    assert.equal(draft.document.getText(), link);
    assert.equal(draft.document.languageId, 'markdown');
    assert.equal(draft.document.isDirty, false);
    assert.ok(draft.selection.isEmpty && draft.selection.active.isEqual(new vscode.Position(0, 0)));
    const list = await owner.directory(root.uri.fsPath);
    assert.equal(list.count(), 0);
    await draft.edit(edit => edit.insert(draft.selection.active, ' '));
    assert.equal(await draft.document.save(), false);
    assert.equal(list.count(), 0);
    assert.ok(hasTab(draft.document) && draft.document.isDirty);
    assert.equal(draft.document.getText(), ' ' + link);
    await draft.edit(edit => edit.replace(draft.document.lineAt(0).range, 'Review'));
    assert.ok(await draft.document.save());
    assert.equal(list.get('0').description, 'Review' + link);
    await waitFor(() => !hasTab(draft.document));
    list.remove('0');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  test('show a fallback for existing tasks with only a source link', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const link = '[Source](src/example.ts#L2-L3)';
    const added = list.addMany([link, '  \n\n' + link]);
    try {
      await execute('refresh');
      assert.equal(tasks().length, 2);
      for (const task of tasks()) {
        assert.equal(task.text, 'Review source');
        assert.ok(task.source);
        assert.ok(task.tooltip.endsWith(link));
      }
    } finally {
      list.removeMany(added);
      await execute('refresh');
    }
  });

  test('gh availability controls enablement independently of GitHub menu visibility', async () => {
    assert.equal(await hasGh(async args => {
      assert.deepEqual(args, ['--version']);
      return 'gh version 2.108.0';
    }), true);
    assert.equal(await hasGh(async () => { throw new Error('missing'); }), false);
    const extension = vscode.extensions.getExtension('cto-af.cto-af-tasks')!;
    const {commands, menus, configuration} = extension.packageJSON.contributes;
    const ghPath = configuration.properties['ctoAfTasks.ghPath'];
    assert.equal(ghPath.default, 'gh');
    assert.equal(ghPath.scope, 'machine');
    const issue = (item: {command: string}) => item.command === 'cto-af-tasks-extension.issue';
    assert.equal(commands.find(issue).enablement, 'ctoAfTasks.hasGh');
    const condition = menus['webview/context'].find(issue).when;
    assert.match(condition, /taskGitHub/);
    assert.doesNotMatch(condition, /hasGh/);
  });

  test('mock gh receives the issue as JSON on stdin and must confirm creation', async () => {
    const issue = {title: '--title', body: 'line one\n$HOME'};
    assert.equal(await createIssue('org/project', issue, async (args, input) => {
      assert.deepEqual(args, ['api', '--hostname', 'github.com', '--method', 'POST',
        'repos/org/project/issues', '--input', '-', '--jq', '.number']);
      assert.deepEqual(JSON.parse(input!), issue);
      return '42';
    }), 42);
    await assert.rejects(createIssue('org/project', issue, async () => 'null'), /issue number/);
    await assert.rejects(createIssue('org/project', issue, async () => {
      throw new Error('timeout');
    }), /task was kept.*timeout/);
    await assert.rejects(createIssue('org/project', issue, async () => {
      throw Object.assign(new Error('missing'), {code: 'ENOENT'});
    }), /unavailable/);
  });

  test('prefer upstream, then origin, unless the folder explicitly names a remote', () => {
    assert.equal(githubRemote('origin https://github.com/org/.. (fetch)'), undefined);
    assert.equal(githubRemote('origin https://github.com.example/org/repo.git (fetch)'), undefined);
    assert.equal(githubRemote('origin git@gitlab.com:org/repo.git (fetch)'), undefined);
    const upstream = 'upstream https://github.com/org/repo.git (fetch)';
    assert.equal(githubRemote(upstream), 'org/repo');
    const origin = 'origin\tgit@github.com:me/fork.git (fetch)';
    const other = 'team https://github.com/team/project.git (fetch)';
    const remotes = [other, origin, upstream].join('\n');
    assert.equal(githubRemote(remotes), 'org/repo');
    assert.equal(githubRemote(upstream + '\n' + origin), 'org/repo');
    assert.equal(githubRemote(other + '\n' + origin), 'me/fork');
    assert.equal(githubRemote(other), 'team/project');
    assert.equal(githubRemote(remotes, 'origin'), 'me/fork');
    assert.equal(githubRemote(remotes, 'team'), 'team/project');
    assert.equal(githubRemote(remotes, 'missing'), undefined);
    assert.equal(githubRemote(remotes + '\nlocal /tmp/repo (fetch)', 'local'), undefined);
    assert.equal(githubRemote(remotes + '\nbackup https://github.com/a/b (push)', 'backup'), undefined);
    const extension = vscode.extensions.getExtension('cto-af.cto-af-tasks')!;
    const setting = extension.packageJSON.contributes.configuration.properties['ctoAfTasks.issueRemote'];
    assert.equal(setting.scope, 'resource');
    assert.equal(setting.default, '');
    assert.equal(githubRemote('origin ssh://git@github.com/org/project.git (fetch)'), 'org/project');
  });

  test('issue title uses the whole first line and the body keeps Markdown indentation', () => {
    const repo = {slug: 'example/project', prefix: ''};
    const title = 'Long title '.repeat(20) + 'end';
    const body = '    sample code\n\nMore details';
    assert.deepEqual(issueText(title + '\r\n' + body, repo), {title, body});
    assert.deepEqual(issueText('Title\nDetails\nNext line', repo),
      {title: 'Title', body: 'Details\nNext line'});
    assert.deepEqual(issueText('Title', repo), {title: 'Title', body: ''});
  });

  test('convert only a confirmed and unchanged GitHub task using a mock issue host', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const task = list.add('Title\n\nDetails\n\n[Source](file%20name.ts#L2-L4)');
    await execute('refresh');
    const row = rows()[0];
    const repo = {slug: 'example/project', prefix: 'packages/app/'};
    const expected = {
      title: 'Title',
      body: 'Details\n\n[Source](https://github.com/example/project/blob/HEAD/packages/app/file%20name.ts#L2-L4)',
    };
    let posted = 0;
    const mock: IssueHost = {
      repository: async () => repo,
      confirm: async (name, issue) => {
        assert.equal(name, repo.slug);
        assert.deepEqual(issue, expected);
        return true;
      },
      create: async (name, issue) => {
        assert.equal(name, repo.slug);
        assert.deepEqual(issue, expected);
        posted++;
        return 42;
      },
    };
    const convert = (override: Partial<IssueHost> = {}) => new IssueConverter({...mock, ...override})
      .convert(row, () => view.row(task), item => list.remove(item.task));
    assert.equal(tasks()[0].github, false);
    assert.equal(await convert(), undefined);
    row.project.github = repo;
    assert.equal(tasks()[0].github, true);
    assert.equal(await convert({confirm: async () => false}), undefined);
    await assert.rejects(convert({repository: async () => undefined}), /remote changed/);
    await assert.rejects(convert({create: async () => { throw new Error('offline'); }}), /offline/);
    assert.equal(posted, 0);
    assert.deepEqual(list.get(task.id), task);
    assert.equal(await convert(), 'https://github.com/example/project/issues/42');
    assert.equal(posted, 1);
    assert.equal(list.count(), 0);
    await execute('refresh');
  });

  test('mock issue conversion protects against concurrent edits and duplicate clicks', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const task = list.add('Original');
    await execute('refresh');
    const row = rows()[0];
    const repo = {slug: 'example/project', prefix: ''};
    row.project.github = repo;
    let posted = 0;
    const converter = new IssueConverter({
      repository: async () => repo,
      confirm: async () => true,
      create: async () => {
        posted++;
        list.edit(task, 'Edited while posting');
        return 123;
      },
    });
    const convert = () => converter.convert(row, () => view.row(task), item => list.remove(item.task));
    const first = convert();
    assert.equal(await convert(), undefined);
    await assert.rejects(first, /issues\/123/);
    assert.equal(list.get(task.id).description, 'Edited while posting');
    await assert.rejects(convert());
    assert.equal(posted, 1);
    list.remove(task.id);
    await execute('refresh');
  });

  test('source links reject unsafe paths and report missing files', async () => {
    assert.equal(sourceLocation('[Source](a.ts#L3-L2)'), undefined);
    assert.equal(sourceLocation('[Source](a.ts#L9007199254740992)'), undefined);
    await assert.rejects(openSource(root, 'no link'), /no valid source location/);
    assert.deepEqual(sourceLocation('[Source](a.ts#L2)'), {file: 'a.ts', first: 2, last: 2, message: ''});
    for (const file of ['%2e%2e/file', '/absolute', 'C:%5Cfile', '%zz']) {
      assert.equal(sourceLocation(`[Source](${file}#L1)`), undefined);
    }
    await assert.rejects(openSource(root, '[Source](missing.ts#L1)'), /Cannot find source file: missing.ts/);
  });

  test('watch external changes, exclude global tasks and protect reused IDs', async () => {
    const list = await owner.directory(root.uri.fsPath);
    owner.global.add('hidden');
    const original = list.add('external');
    await waitFor(() => rows()[0]?.task.uuid === original.uuid);
    const stale = rows()[0];
    const ref = tasks()[0];
    list.edit(original, 'changed');
    await waitFor(() => rows()[0]?.task.description === 'changed');
    list.remove(original.id);
    const replacement = list.add('replacement');
    await waitFor(() => rows()[0]?.task.uuid === replacement.uuid);
    assert.throws(() => view.row(ref), /changed or was removed/);
    await execute('done', stale);
    assert.equal(list.get(original.id).uuid, replacement.uuid);
    assert.equal(rows().length, 1);
    list.remove(replacement);
    await waitFor(() => rows().length === 0);
  });

  test('cancel Find and Send from the command palette without changing the task', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const task = list.add('keep this task');
    try {
      await execute('refresh');
      const selected = view.selected;
      for (const command of ['find', 'send']) {
        const pending = execute(command);
        await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        await pending;
        assert.equal(view.selected, selected);
        assert.deepEqual(list.get(task.id), task);
      }
    } finally {
      list.remove(task);
      await execute('refresh');
    }
  });

  test('changing the issue remote reloads the project and preserves tasks', async () => {
    const config = vscode.workspace.getConfiguration('ctoAfTasks', root.uri);
    const target = vscode.ConfigurationTarget.Workspace;
    const previous = config.inspect<string>('issueRemote')?.workspaceValue;
    const list = await owner.directory(root.uri.fsPath);
    const task = list.add('preserve me');
    const before = projects.folders[0];
    try {
      await config.update('issueRemote', 'test-remote', target);
      await waitFor(() => projects.folders[0] !== before && rows()[0]?.task.uuid === task.uuid);
      await execute('issue');
      await execute('issue', tasks()[0]);
      assert.deepEqual(list.get(task.id), task);
    } finally {
      list.remove(task);
      await config.update('issueRemote', previous, target);
      await execute('refresh');
    }
  });

  test('sidebar follows changes to the workbench hover delay without reloading', async () => {
    const config = vscode.workspace.getConfiguration('workbench.hover');
    const target = vscode.ConfigurationTarget.Workspace;
    const previous = config.inspect<number>('delay')?.workspaceValue;
    const delays: number[] = [];
    const listener = projects.onDidChange(() => delays.push(view.hoverDelay));
    try {
      for (const ms of [725, 0]) {
        await config.update('delay', ms, target);
        await waitFor(() => delays.includes(ms));
        assert.equal(view.hoverDelay, ms);
      }
    } finally {
      listener.dispose();
      await config.update('delay', previous, target);
    }
  });

  test('webview reveals literal task text and rejects stale actions after edits', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const text = '<button>Example</button> ' + 'long word '.repeat(50) + '\nNext line';
    const task = list.add(text);
    await execute('refresh');
    const ref = tasks()[0];
    assert.equal(ref.text, text);
    assert.equal(ref.tooltip, text);
    assert.equal(ref.author, task.author);
    assert.equal(ref.created, task.created);
    await view.reveal(rows()[0]);
    await waitFor(() => view.selected === task.uuid);
    const edited = list.edit(task, 'Updated');
    await view.receive({action: 'done', uuid: ref.uuid, version: ref.version});
    assert.equal(list.get(task.id).version, edited.version);
    list.remove(edited);
    await execute('refresh');
  });

  test('reject blank or stale saves without overwriting a concurrent edit', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const original = list.add('original');
    await execute('refresh');
    await execute('edit', rows()[0]);
    const uri = vscode.window.activeTextEditor!.document.uri;
    await assert.rejects(async () => vscode.workspace.fs.writeFile(uri, Buffer.from('  ')));
    const changed = list.edit(original, 'external edit');
    await assert.rejects(async () => vscode.workspace.fs.writeFile(uri, Buffer.from('stale edit')));
    assert.equal(list.get(original.id).description, 'external edit');
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uri.toString());
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    list.remove(changed);
  });

  test('badge counts unseen additions and clears when Tasks is viewed', async () => {
    const list = await owner.directory(root.uri.fsPath);
    await vscode.commands.executeCommand('workbench.view.explorer');
    await waitFor(() => !view.visible);
    await execute('add');
    const editor = vscode.window.activeTextEditor!;
    await editor.edit(change => change.insert(new vscode.Position(0, 0), 'local'));
    assert.ok(await editor.document.save());
    assert.equal(view.badge?.value ?? 0, 0);
    await waitFor(() => !hasTab(editor.document));
    list.remove('0');
    await waitFor(() => !view.visible && rows().length === 0);
    const [first, second] = list.addMany(['first unread', 'second unread']);
    await waitFor(() => view.badge?.value === 2);
    await execute('refresh');
    assert.equal(view.badge?.value, 2);
    assert.equal(view.visible, false);
    list.remove(first);
    const edited = list.edit(second, 'still unread');
    await waitFor(() => rows().length === 1 && rows()[0].task.version === edited.version);
    assert.equal(view.badge?.value, 1);
    await vscode.commands.executeCommand('ctoAfTasks.list.focus');
    await waitFor(() => view.visible);
    // The extension host can be running in the background during tests.
    setFocus(true);
    assert.equal(view.badge, undefined);
    assert.equal(tasks()[0].fresh, true);
    await execute('refresh');
    assert.equal(tasks()[0].fresh, true);
    const config = vscode.workspace.getConfiguration('ctoAfTasks');
    const target = vscode.ConfigurationTarget.Workspace;
    const previous = config.inspect<number>('highlightDuration')?.workspaceValue;
    assert.equal(config.inspect<number>('highlightDuration')?.defaultValue, 5000);
    try {
      await config.update('highlightDuration', 250, target);
      await waitFor(() => !tasks()[0].fresh);
      await config.update('highlightDuration', 0, target);
      setFocus(false);
      const unseen = list.add('no dot');
      await waitFor(() => view.badge?.value === 1);
      setFocus(true);
      assert.equal(view.badge, undefined);
      assert.equal(tasks()[1].fresh, false);
      list.remove(unseen);
      await waitFor(() => rows().length === 1);
    } finally {
      await config.update('highlightDuration', previous, target);
    }
    assert.ok(view.visible);
    assert.equal(view.badge, undefined);
    assert.equal(tasks()[0].fresh, false);
    await vscode.commands.executeCommand('workbench.view.explorer');
    await waitFor(() => !view.visible);
    assert.equal(tasks()[0].fresh, false);
    list.edit(edited, 'seen task edited');
    await waitFor(() => rows()[0]?.task.description === 'seen task edited');
    assert.equal(view.badge, undefined);
    list.remove(second.id);
    const replacement = list.add('reused ID');
    await waitFor(() => view.badge?.value === 1);
    list.remove(replacement);
    await waitFor(() => !view.badge);
  });

  test('assistant picker only includes active extensions', async () => {
    assert.deepEqual(activeAgents(() => false), []);
    const choices = activeAgents(id => id === 'anthropic.claude-code');
    assert.deepEqual(choices.map(agent => agent.label), ['Claude Code']);
    assert.ok((await vscode.commands.getCommands()).includes('cto-af-tasks-extension.send'));
  });

  test('remember the selected assistant in the project and replace it only on selection', async () => {
    const agents = activeAgents(() => true);
    const [codex, claude, copilot] = agents;
    const uri = vscode.Uri.joinPath(root.uri, '.vscode', 'settings.json');
    const settings = async () => JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString());
    const config = vscode.workspace.getConfiguration('ctoAfTasks', root.uri);
    try {
      assert.equal(await chooseAssistant(root, [codex], async () => assert.fail('unexpected picker')), codex);
      assert.equal(await chooseAssistant(root, agents, async () => undefined), undefined);
      assert.equal(await chooseAssistant(root, agents, async () => codex), codex);
      assert.equal((await settings())['ctoAfTasks.assistant'], codex.id);
      assert.equal(await chooseAssistant(root, agents, async () => assert.fail('unexpected picker')), codex);
      assert.equal(await chooseAssistant(root, [claude], async () => assert.fail('unexpected picker')), claude);
      assert.equal((await settings())['ctoAfTasks.assistant'], codex.id);
      assert.equal(await chooseAssistant(root, [claude, copilot], async () => claude), claude);
      assert.equal((await settings())['ctoAfTasks.assistant'], claude.id);
    } finally {
      await config.update('assistant', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    }
  });

  test('Copy Prompt checks the task only after confirmation', async () => {
    const copied: string[] = [];
    const host = {
      ask: async () => 'Copy Prompt' as const,
      copy: async (text: string) => { copied.push(text); },
    };
    await offerCopy('No assistant', () => 'implement task 3', host);
    const stale = (): never => assert.fail('stale task');
    await offerCopy('No assistant', stale, {...host, ask: async () => undefined});
    await assert.rejects(offerCopy('No assistant', stale, host), /stale task/);
    assert.deepEqual(copied, ['implement task 3']);
  });

  test('Codex keeps the current thread and never submits or pastes after losing focus', async () => {
    const calls: string[] = [];
    const host = {
      copy: async (text: string) => { calls.push(text); },
      run: async (command: string) => { calls.push(command); },
      focused: () => true,
    };
    await pasteCodexDraft('implement task 1', host);
    assert.deepEqual(calls, [
      'implement task 1', 'chatgpt.sidebarSecondaryView.focus', 'editor.action.clipboardPasteAction',
    ]);
    calls.length = 0;
    await pasteCodexDraft('implement task 1', {...host, focused: () => false});
    assert.deepEqual(calls, ['implement task 1', 'chatgpt.sidebarSecondaryView.focus']);
  });

  test('prepare assistant drafts without changing the task or submitting chat', async () => {
    const list = await owner.directory(root.uri.fsPath);
    const task = list.add('Review café & tests? #42\nCheck a+b=100% &prompt=other');
    await execute('refresh');
    const row = rows()[0];
    const prompt = currentPrompt(projects, row);
    assert.equal(prompt, `implement task ${task.id} (version ${task.version})`);
    const [codex, claude, copilot] = activeAgents(() => true);
    assert.deepEqual(destination(codex, prompt), {codexDraft: prompt});
    const {uri} = destination(claude, prompt);
    assert.ok(uri);
    assert.equal(uri.authority, claude.id);
    assert.equal(uri.path, '/open');
    const query = new URLSearchParams(vscode.Uri.parse(uri.toString()).query);
    assert.deepEqual(query.getAll('prompt'), [prompt]);
    assert.deepEqual(destination(copilot, prompt), {
      command: 'workbench.action.chat.open', options: {query: prompt, isPartialQuery: true},
    });
    assert.equal(list.get(task.id).version, task.version);
    list.remove(task);
    const replacement = list.add('replacement');
    assert.throws(() => currentPrompt(projects, row), {name: 'VersionConflictError'});
    list.remove(replacement);
  });

  test('Auto Save creates a task without closing its editor', async () => {
    const files = vscode.workspace.getConfiguration('files');
    const target = vscode.ConfigurationTarget.Workspace;
    const list = await owner.directory(root.uri.fsPath);
    try {
      await files.update('autoSaveDelay', 100, target);
      await files.update('autoSave', 'afterDelay', target);
      await execute('add');
      const editor = vscode.window.activeTextEditor!;
      await editor.edit(change => change.insert(new vscode.Position(0, 0), 'Keep typing'));
      await waitFor(() => !editor.document.isDirty && list.count() === 1);
      assert.equal(vscode.window.activeTextEditor?.document, editor.document);
      await editor.edit(change => change.insert(new vscode.Position(0, 11), '!'));
      await waitFor(() => list.get('0').description === 'Keep typing!');
      assert.equal(list.count(), 1);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      list.remove('0');
    } finally {
      await files.update('autoSave', undefined, target);
      await files.update('autoSaveDelay', undefined, target);
    }
  });

  test('collapsed folders retain their badge until expanded', async () => {
    const dir = path.join(root.uri.fsPath, 'collapsed');
    await mkdir(dir);
    const other = await owner.directory(dir);
    other.add('already present');
    const folders = [root, {name: 'collapsed', index: 1, uri: vscode.Uri.file(dir)}];
    await projects.reload(folders);
    await vscode.commands.executeCommand('ctoAfTasks.list.focus');
    await waitFor(() => view.visible);
    setFocus(true);
    const folder = projects.folders[1];
    await view.receive({action: 'collapse', cwd: folder.list.cwd!, collapsed: true});
    await waitFor(() => view.folder(folder).collapsed);
    other.add('unseen');
    await waitFor(() => view.badge?.value === 1);
    assert.equal(view.folder(folder).unread, 1);
    await projects.reload(folders);
    const restored = projects.folders[1];
    assert.equal(view.badge?.value, 1);
    setFocus(false);
    view.changeExpansion(restored, false);
    assert.equal(view.badge?.value, 1);
    setFocus(true);
    await waitFor(() => !view.badge);
    assert.equal(view.folder(restored).tasks[0].fresh, false);
    assert.equal(view.folder(restored).tasks[1].fresh, true);
    assert.equal(view.folder(restored).unread, 0);
    await projects.reload([root]);
  });

  test('find workspace tasks with FTS5 and reveal the correct folder despite duplicate IDs', async () => {
    const dir = path.join(root.uri.fsPath, 'search');
    await mkdir(dir);
    const first = await owner.directory(root.uri.fsPath);
    const second = await owner.directory(dir);
    const local = first.add('parser');
    const other = second.add('review\nlexer');
    const global = owner.global.add('parser');
    await projects.reload([root, {name: 'search', index: 1, uri: vscode.Uri.file(dir)}]);
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & {row: Row}>();
    try {
      const result = findTask(projects, picker);
      picker.value = 'nonexistent';
      await waitFor(() => picker.title === 'Find Task — No matches');
      picker.value = ' ';
      await waitFor(() => picker.title === 'Find Task');
      assert.equal(picker.items.length, 0);
      picker.value = 'parser OR';
      await waitFor(() => picker.title !== 'Find Task');
      assert.equal(picker.items.length, 0);
      assert.match(picker.title!, /error|syntax/i);
      picker.value = 'parser OR lex*';
      await waitFor(() => picker.items.length === 2);
      assert.deepEqual(picker.items.map(item => item.description), [root.name + ' · 0', 'search · 0']);
      assert.equal(picker.items[1].label, 'review lexer');
      picker.value = 'lex*';
      await waitFor(() => picker.activeItems[0]?.row.task.uuid === other.uuid);
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      const selected = await result;
      assert.ok(selected);
      assert.equal(selected.task.uuid, other.uuid);
      projects.refresh(selected.project);
      view.changeExpansion(selected.project, true);
      await waitFor(() => view.folder(selected.project).collapsed);
      await view.reveal(projects.currentRow(selected));
      await waitFor(() => view.selected === other.uuid);
      assert.equal(view.folder(selected.project).collapsed, false);
      second.remove(other);
      second.add('replacement');
      assert.throws(() => projects.currentRow(selected), {name: 'VersionConflictError'});
    } finally {
      picker.dispose();
      first.remove(local);
      owner.global.remove(global);
      await projects.reload([root]);
    }
  });

  test('group roots and stop watching removed folders', async () => {
    const dir = path.join(root.uri.fsPath, 'other & café #2');
    await mkdir(dir);
    const other = await owner.directory(dir);
    other.add('second folder');
    await projects.reload([root, {name: 'other', index: 1, uri: vscode.Uri.file(dir)}]);
    const roots = projects.folders;
    assert.equal(roots.length, 2);
    assert.equal(roots[0].items.length, 0);
    assert.equal(roots[1].items[0].task.description, 'second folder');
    const pending = projects.chooseProject();
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    assert.equal(await pending, undefined);
    const prompt = currentPrompt(projects, roots[1].items[0]);
    assert.equal(prompt, `implement task 0 (version ${roots[1].items[0].task.version}) in ${JSON.stringify(other.cwd)}`);
    for (const agent of activeAgents(() => true)) {
      const {uri} = destination(agent, prompt);
      if (uri) {
        assert.equal(new URLSearchParams(vscode.Uri.parse(uri.toString()).query).get('prompt'), prompt);
      }
    }
    await projects.reload([]);
    assert.deepEqual(projects.folders, []);
    await projects.reload([root]);
    assert.deepEqual(rows(), []);
  });
});
