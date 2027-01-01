import * as vscode from 'vscode';
import {VersionConflictError, type Task} from '@cto.af/tasks';
import type {Projects} from './projects';
import type {Unread} from './unread';

type Change = {before: Task; after?: Task} | {before?: undefined; after: Task};

export class TaskHistory {
    private readonly undoStack: Change[] = [];
    private readonly redoStack: Change[] = [];

    constructor(private readonly projects: Projects, private readonly unread: Unread) {}

    record(change: Change): void {
        this.redoStack.length = 0;
        this.undoStack.push(change);
        if (this.undoStack.length > 100) {
            this.undoStack.shift();
        }
        this.updateContext();
    }

    private updateContext(): void {
        void vscode.commands.executeCommand('setContext', 'ctoAfTasks.canUndo', this.undoStack.length > 0);
        void vscode.commands.executeCommand('setContext', 'ctoAfTasks.canRedo', this.redoStack.length > 0);
    }

    undo(): void {
        this.reverse(this.undoStack, this.redoStack, 'undo');
    }

    redo(): void {
        this.reverse(this.redoStack, this.undoStack, 'redo');
    }

    // Both stacks contain changes to reverse. Save the actual inverse so
    // the next operation uses the new version and any reassigned task ID.
    private reverse(source: Change[], destination: Change[], action: 'undo' | 'redo'): void {
        const change = source.at(-1);
        if (!change) {
            return;
        }
        const {before, after} = change;
        const cwd = (before ?? change.after).cwd;
        const project = this.projects.folders.find(folder => folder.list.cwd === cwd);
        if (!project) {
            source.pop();
            this.updateContext();
            throw new Error(`Skipped ${action} because the task folder is no longer open.`);
        }

        const {list} = project;
        try {
            if (!before) {
                destination.push({before: list.remove(change.after)});
            } else {
                const restored = after ? list.edit(after, before.description) : list.restore(before);
                destination.push({before: after, after: restored});
                this.unread.markSeen(restored);
                // Rebind only the exact previous snapshot. An intervening CLI
                // edit must still cause a conflict on the next operation.
                const previous = source.find(entry =>
                    entry.after?.uuid === before.uuid && entry.after.version === before.version);
                if (previous) {
                    previous.after = restored;
                }
                if (restored.id !== before.id) {
                    void vscode.window.showInformationMessage(
                        `Restored task ${before.id} as ${restored.id} because its ID was reused.`);
                }
            }
            source.pop();
        } catch (error) {
            if (error instanceof VersionConflictError) {
                source.pop();
                throw new Error(`Skipped ${action} because the task changed or its removal history expired.`);
            }
            throw error;
        } finally {
            this.updateContext();
            this.projects.refresh(project);
        }
    }
}
