import {randomUUID} from 'node:crypto';
import * as vscode from 'vscode';
import {TaskNotFoundError, VersionConflictError, type Task} from '@cto.af/tasks';
import type {Project, Projects} from './projects';

interface Draft {
    project: Project;
    task?: Task;
    bytes: Uint8Array;
    modified: number;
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
    private readonly close = vscode.workspace.onDidCloseTextDocument(document => {
        this.drafts.delete(document.uri.toString());
    });

    constructor(
        private readonly projects: Projects,
        private readonly seen: (task: Task) => void,
    ) {}

    async open(project: Project, task?: Task): Promise<void> {
        const name = task ? 'Task ' + task.id : 'New Task';
        const uri = vscode.Uri.from({scheme: 'cto-af-task', path: `/${randomUUID()}/${name}.txt`});
        this.drafts.set(uri.toString(), {
            project, task, bytes: Buffer.from(task?.description ?? ''), modified: Date.now(),
        });
        try {
            const document = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(document, {preview: false});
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
        const text = Buffer.from(bytes).toString('utf8');
        try {
            draft.task = draft.task ? project.list.edit(draft.task, text) : project.list.add(text);
        } catch (error) {
            this.projects.refresh(project);
            throw vscode.FileSystemError.Unavailable(explain(error));
        }
        this.seen(draft.task);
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
        this.close.dispose();
        this.events.dispose();
        this.drafts.clear();
    }
}
