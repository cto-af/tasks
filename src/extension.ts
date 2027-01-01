import * as vscode from 'vscode';
import {sendTask} from './handoff';
import {Unread} from './unread';
import {TaskEditors, explain} from './editor';
import {Projects, type Project, type Row} from './projects';

export async function activate(context: vscode.ExtensionContext) {
    const projects = new Projects(message => { view.message = message; });
    const view = vscode.window.createTreeView('ctoAfTasks.list', {
        treeDataProvider: projects, manageCheckboxStateManually: true,
    });
    const unread = new Unread(context.workspaceState);
    const editors = new TaskEditors(projects, task => unread.markSeen(task));

    function updateBadge(): void {
        const count = unread.count(projects.folders, view.visible && vscode.window.state.focused);
        view.badge = count ? {
            value: count, tooltip: `${count} unread task${count === 1 ? '' : 's'}`,
        } : undefined;
    }

    function report(error: unknown): void {
        void vscode.window.showErrorMessage(explain(error));
    }

    function done(row: Row): void {
        const project = projects.resolve(row.project);
        try {
            project.list.remove(row.task);
        } finally {
            projects.refresh(project);
        }
    }

    function command<T>(name: string, run: (item?: T) => Promise<void>): vscode.Disposable {
        return vscode.commands.registerCommand('cto-af-tasks-extension.' + name,
            (item?: T) => run(item).catch(report));
    }

    context.subscriptions.push(
        view, projects, editors,
        projects.onDidChangeTreeData(updateBadge),
        view.onDidChangeVisibility(updateBadge),
        vscode.window.onDidChangeWindowState(updateBadge),
        vscode.workspace.registerFileSystemProvider('cto-af-task', editors, {isCaseSensitive: true}),
        vscode.workspace.onDidChangeWorkspaceFolders(() => projects.reload()),
        command('refresh', () => projects.reload()),
        command<Project>('add', async item => {
            const project = await projects.chooseProject(item);
            if (project) {
                await editors.open(project);
            }
        }),
        command<Row>('edit', async item => {
            const row = await projects.chooseRow(item);
            if (row) {
                await editors.open(row.project, row.task);
            }
        }),
        command<Row>('send', async item => {
            const row = await projects.chooseRow(item);
            if (row) {
                await sendTask(projects, row);
            }
        }),
        command<Row>('done', async item => {
            const row = await projects.chooseRow(item);
            if (row) {
                done(row);
            }
        }),
        view.onDidChangeCheckboxState(({items}) => {
            for (const [item, state] of items) {
                if ('task' in item && state === vscode.TreeItemCheckboxState.Checked) {
                    try {
                        done(item);
                    } catch (error) {
                        report(error);
                    }
                }
            }
        }),
    );
    await projects.reload();
    if (context.extensionMode === vscode.ExtensionMode.Test) {
        return {projects, view};
    }
}
