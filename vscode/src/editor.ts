import {randomUUID} from 'node:crypto';
import {sep} from 'node:path';
import * as vscode from 'vscode';
import {TaskNotFoundError, VersionConflictError, type Task} from '@cto.af/tasks';
import type {Project, Projects} from './projects';
import {sourceLocation} from './source';

interface Draft {
  project: Project;
  task?: Task;
  bytes: Uint8Array;
  modified: number;
  closeAfterSave?: vscode.Tab;
}

export function explain(error: unknown): string {
  if (error instanceof TaskNotFoundError || error instanceof VersionConflictError) {
    return 'This task changed or was removed. Reopen the latest task before trying again.';
  }
  return error instanceof Error ? error.message : String(error);
}

// Each open editor owns its original snapshot, independent of the live tree.
export class TaskEditors implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly drafts = new Map<string, Draft>();
  private readonly events = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.events.event;
  // Changing language mode closes and reopens the document in the same tab.
  private readonly close = vscode.window.tabGroups.onDidChangeTabs(({closed}) => {
    for (const {input} of closed) {
      if (input instanceof vscode.TabInputText) {
        const key = input.uri.toString();
        if (this.drafts.has(key) && !this.findTab(key)) {
          this.drafts.delete(key);
        }
      }
    }
  });

  private findTab(key: string): vscode.Tab | undefined {
    const groups = vscode.window.tabGroups;
    return [groups.activeTabGroup, ...groups.all]
      .flatMap(group => group.tabs)
      .find(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key);
  }

  // Capture the tab at save time in case focus changes during the write.
  private readonly saving = vscode.workspace.onWillSaveTextDocument(({document, reason}) => {
    const draft = this.drafts.get(document.uri.toString());
    if (!draft) {
      return;
    }
    draft.closeAfterSave = undefined;
    if (reason === vscode.TextDocumentSaveReason.Manual &&
      vscode.workspace.getConfiguration('ctoAfTasks').get('closeOnSave', true)) {
      draft.closeAfterSave = this.findTab(document.uri.toString());
    }
  });
  private readonly saved = vscode.workspace.onDidSaveTextDocument(document => {
    const draft = this.drafts.get(document.uri.toString());
    if (!draft?.closeAfterSave) {
      return;
    }
    const tab = draft.closeAfterSave;
    draft.closeAfterSave = undefined;
    if (draft.task && !document.isDirty) {
      void vscode.window.tabGroups.close(tab);
    }
  });

  constructor(
    private readonly projects: Projects,
    private readonly savedTask: (after: Task, before?: Task) => void,
  ) {}

  async fromSource(mode: 'cursor' | 'selection'): Promise<void> {
    const source = vscode.window.activeTextEditor;
    if (!source || source.document.uri.scheme !== 'file') {
      throw new Error('Open a project file first.');
    }
    if (mode === 'selection' && source.selection.isEmpty) {
      throw new Error('Select text in a project file first.');
    }
    const {document, selection} = source;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const project = this.projects.folders.find(item => item.folder.uri.toString() === folder?.uri.toString());
    if (!project) {
      throw new Error('Open the file’s workspace folder before creating a task.');
    }

    const file = vscode.workspace.asRelativePath(document.uri, false).split(sep)
      .map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29'))
      .join('/');
    const start = new vscode.Position(0, 0);
    if (mode === 'cursor') {
      // Start clean so Auto Save cannot create a task from the link alone.
      const text = `\n\n[Source](${file}#L${selection.active.line + 1})`;
      const editor = await this.open(project, undefined, text);
      editor.selection = new vscode.Selection(start, start);
      return;
    }
    const first = selection.start.line + 1;
    // The end is exclusive when a selection stops at the start of a line.
    const last = selection.end.line + (selection.end.character === 0 ? 0 : 1);
    const lines = first === last ? `L${first}` : `L${first}-L${last}`;
    // Keep code indentation, but don't let a leading blank line hide the preview.
    const selected = document.getText(selection).replace(/^(?:[ \t]*\r?\n)+/u, '').replace(/[\r\n]+$/u, '');
    if (!selected.trim()) {
      throw new Error('Select some nonblank text first.');
    }
    const text = `${selected}\n\n[Source](${file}#${lines})`;
    const editor = await this.open(project);
    // Insert as an edit so Save works even if the user makes no changes.
    if (!await editor.edit(edit => edit.insert(start, text))) {
      throw new Error('Could not insert the selection into the task draft.');
    }
    editor.selection = new vscode.Selection(start, start);
    editor.revealRange(editor.selection);
  }

  async open(project: Project, task?: Task, text = task?.description ?? ''): Promise<vscode.TextEditor> {
    const name = task ? 'Task ' + task.id : 'New Task';
    const uri = vscode.Uri.from({scheme: 'cto-af-task', path: `/${randomUUID()}/${name}.md`});
    this.drafts.set(uri.toString(), {
      project, task, bytes: Buffer.from(text), modified: Date.now(),
    });
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      return await vscode.window.showTextDocument(document, {preview: false});
    } catch (error) {
      this.drafts.delete(uri.toString());
      throw error;
    }
  }

  private draft(uri: vscode.Uri): Draft {
    const draft = this.drafts.get(uri.toString());
    if (!draft) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return draft;
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const draft = this.draft(uri);
    return {type: vscode.FileType.File, ctime: 0, mtime: draft.modified, size: draft.bytes.length};
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.draft(uri).bytes;
  }

  writeFile(uri: vscode.Uri, bytes: Uint8Array): void {
    const draft = this.draft(uri);
    const project = this.projects.resolve(draft.project);
    const before = draft.task;
    const text = Buffer.from(bytes).toString('utf8');
    const location = sourceLocation(text);
    if (location && !location.message.trim()) {
      throw vscode.FileSystemError.Unavailable('Enter a task description above the source link.');
    }
    try {
      draft.task = draft.task ? project.list.edit(draft.task, text) : project.list.add(text);
    } catch (error) {
      this.projects.refresh(project);
      throw vscode.FileSystemError.Unavailable(explain(error));
    }
    this.savedTask(draft.task, before);
    draft.bytes = bytes.slice();
    draft.modified = Math.max(Date.now(), draft.modified + 1);
    this.projects.refresh(project);
    this.events.fire([{type: vscode.FileChangeType.Changed, uri}]);
  }

  watch(): vscode.Disposable { return new vscode.Disposable(() => {}); }
  readDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  createDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  delete(): never { throw vscode.FileSystemError.NoPermissions(); }
  rename(): never { throw vscode.FileSystemError.NoPermissions(); }

  dispose(): void {
    this.saving.dispose();
    this.saved.dispose();
    this.close.dispose();
    this.events.dispose();
    this.drafts.clear();
  }
}
