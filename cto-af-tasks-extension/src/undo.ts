import * as vscode from 'vscode';
import {VersionConflictError, type Task} from '@cto.af/tasks';
import type {Projects} from './projects';
import type {Unread} from './unread';

type Change = {before: Task; after?: Task} | {before?: undefined; after: Task};

export class TaskHistory {
    private readonly stack: Change[] = [];

    constructor(private readonly projects: Projects, private readonly unread: Unread) {}

    record(change: Change): void {
        this.stack.push(change);
        if (this.stack.length > 100) {
            this.stack.shift();
        }
        this.updateContext();
    }

    private updateContext(): void {
        void vscode.commands.executeCommand('setContext', 'ctoAfTasks.canUndo', this.stack.length > 0);
    }

    undo(): void {
        const change = this.stack.at(-1);
        if (!change) {
            return;
        }
        const {before, after} = change;
        const cwd = (before ?? change.after).cwd;
        const project = this.projects.folders.find(folder => folder.list.cwd === cwd);
        if (!project) {
            this.stack.pop();
            this.updateContext();
            throw new Error('Skipped undo because the task folder is no longer open.');
        }

        const {list} = project;
        try {
            if (!before) {
                list.remove(change.after);
            } else {
                const restored = after ? list.edit(after, before.description) : list.restore(before);
                this.unread.markSeen(restored);
                // Rebind only the exact previous snapshot. An intervening CLI
                // edit must still cause a conflict on the next undo.
                const previous = this.stack.find(entry =>
                    entry.after?.uuid === before.uuid && entry.after.version === before.version);
                if (previous) {
                    previous.after = restored;
                }
                if (restored.id !== before.id) {
                    void vscode.window.showInformationMessage(
                        `Restored task ${before.id} as ${restored.id} because its ID was reused.`);
                }
            }
            this.stack.pop();
        } catch (error) {
            if (error instanceof VersionConflictError) {
                this.stack.pop();
                throw new Error('Skipped undo because the task changed or its removal history expired.');
            }
            throw error;
        } finally {
            this.updateContext();
            this.projects.refresh(project);
        }
    }
}
