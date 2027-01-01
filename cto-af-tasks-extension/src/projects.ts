import {sourceLocation} from './source';
import * as vscode from 'vscode';
import type {Unread} from './unread';
import {ExpiredRevisionError, Tasks, type Task, type TaskList} from '@cto.af/tasks';

export interface Project {
    folder: vscode.WorkspaceFolder;
    list: TaskList;
    items: Row[];
}

export interface Row {
    project: Project;
    task: Task;
}

export type Item = Project | Row;

export class Projects implements vscode.TreeDataProvider<Item>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.changed.event;
    private controller = new AbortController();
    private database?: Tasks;
    private roots: Project[] = [];

    get folders(): readonly Project[] {
        return this.roots;
    }
    private message?: string;

    constructor(
        private readonly unread: Unread,
        private readonly status: (message: string | undefined) => void,
    ) {}

    redraw(): void {
        this.changed.fire();
    }

    async reload(folders = vscode.workspace.workspaceFolders ?? []): Promise<void> {
        this.stop();
        this.controller = new AbortController();
        const {signal} = this.controller;
        this.message = undefined;
        this.show(folders.length ? 'Loading tasks…' : 'Open a folder to see its tasks.');
        if (!folders.length) {
            return;
        }
        try {
            const database = await Tasks.open();
            if (signal.aborted) {
                database.close();
                return;
            }
            this.database = database;
            for (const folder of folders) {
                try {
                    const list = await database.directory(folder.uri.fsPath);
                    if (signal.aborted) {
                        return;
                    }
                    if (this.roots.some(root => root.list.cwd === list.cwd)) {
                        continue;
                    }
                    const project: Project = {folder, list, items: []};
                    const snapshot = list.snapshot();
                    project.items = snapshot.tasks.map(task => ({project, task}));
                    this.roots.push(project);
                    void this.watch(project, snapshot.revision, signal);
                } catch (error) {
                    if (!signal.aborted) {
                        this.message = `Cannot load ${folder.name}: ${error}. Try Refresh.`;
                    }
                }
            }
            if (!signal.aborted) {
                this.render();
            }
        } catch (error) {
            if (!signal.aborted) {
                this.show(`Cannot open tasks: ${error}. Try Refresh.`);
            }
        }
    }

    private async watch(project: Project, since: number, signal: AbortSignal): Promise<void> {
        while (!signal.aborted) {
            try {
                for await (const change of project.list.watch({since, signal})) {
                    if (!signal.aborted && change.revision > since) {
                        // Coalesce batches and keep the API's chronological order.
                        since = this.refresh(project);
                    }
                }
                return;
            } catch (error) {
                if (signal.aborted) {
                    return;
                }
                if (error instanceof ExpiredRevisionError) {
                    try {
                        since = this.refresh(project);
                        continue;
                    } catch (retryError) {
                        error = retryError;
                    }
                }
                this.message = `Watch stopped for ${project.folder.name}: ${error}. Try Refresh.`;
                this.render();
                return;
            }
        }
    }

    refresh(project: Project): number {
        const snapshot = project.list.snapshot();
        project.items = snapshot.tasks.map(task => ({project, task}));
        this.render();
        return snapshot.revision;
    }

    private render(): void {
        this.show(this.message);
    }

    private show(message?: string): void {
        this.status(message);
        this.changed.fire();
    }

    getChildren(item?: Item): Item[] {
        if (item) {
            return 'task' in item ? [] : item.items;
        }
        return this.roots.length === 1 ? this.roots[0].items : this.roots;
    }

    getParent(item: Item): Project | undefined {
        return this.roots.length > 1 && 'task' in item ? item.project : undefined;
    }

    find(query: string): Row[] {
        return this.roots.flatMap(project =>
            project.list.find(query).map(task => ({project, task})));
    }

    // A watcher may have replaced the rows or not yet seen a new match.
    currentRow({project, task}: Row): Row {
        const root = this.resolve(project);
        const current = root.list.get(task.id, {ifVersion: task.version});
        const match = () => root.items.find(row => row.task.uuid === current.uuid && row.task.version === current.version);
        const row = match();
        if (row) {
            return row;
        }
        this.refresh(root);
        const refreshed = match();
        if (!refreshed) {
            throw new Error('This task changed. Search again.');
        }
        return refreshed;
    }

    getTreeItem(item: Item): vscode.TreeItem {
        if (!('task' in item)) {
            const state = this.unread.isCollapsed(item)
                ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
            const node = new vscode.TreeItem(item.folder.name, state);
            node.id = item.list.cwd!;
            node.contextValue = 'project';
            node.iconPath = new vscode.ThemeIcon('folder');
            node.tooltip = item.folder.uri.fsPath;
            const count = this.unread.unreadIn(item);
            node.description = count ? `${item.items.length} · ${count} unread` : String(item.items.length);
            return node;
        }
        const {task} = item;
        const node = new vscode.TreeItem({
            label: `${task.id}  ${task.description.split(/\r?\n/, 1)[0]}`,
            highlights: [[0, task.id.length]],
        });
        node.id = task.uuid;
        node.contextValue = sourceLocation(task.description) ? 'taskSource' : 'task';
        if (this.unread.isNew(task)) {
            node.description = 'New';
            node.iconPath = new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('list.highlightForeground'));
        }
        node.checkboxState = vscode.TreeItemCheckboxState.Unchecked;
        node.tooltip = [task.description, '', task.author, task.created].filter(value => value !== null).join('\n');
        return node;
    }

    async chooseProject(item?: Project): Promise<Project | undefined> {
        if (item) {
            return this.resolve(item);
        }
        if (this.roots.length === 1) {
            return this.roots[0];
        }
        if (!this.roots.length) {
            throw new Error('Open a project folder to add tasks.');
        }
        const pick = await vscode.window.showQuickPick(this.roots.map(project => ({
            label: project.folder.name, description: project.list.cwd!, project,
        })), {placeHolder: 'Choose a task list'});
        return pick?.project;
    }

    async chooseRow(item?: Row): Promise<Row | undefined> {
        if (item) {
            return item;
        }
        const choices = this.roots.flatMap(project => project.items.map(row => ({
            label: row.task.id + '  ' + row.task.description,
            description: project.folder.name, row,
        })));
        return (await vscode.window.showQuickPick(choices, {placeHolder: 'Choose a task'}))?.row;
    }

    // Editors may outlive a manual refresh or workspace folder change.
    resolve(project: Project): Project {
        const current = this.roots.find(root => root.list.cwd === project.list.cwd);
        if (!current) {
            throw new Error('This task list is no longer open.');
        }
        return current;
    }

    private stop(): void {
        this.controller.abort();
        this.database?.close();
        this.database = undefined;
        this.roots = [];
    }

    dispose(): void {
        this.stop();
        this.changed.dispose();
    }
}
