import * as vscode from 'vscode';
import {openSource} from './source';
import {findTask} from './find';
import {sendTask} from './handoff';
import {Unread} from './unread';
import {TaskEditors, explain} from './editor';
import {Projects, type Project, type Row} from './projects';

export async function activate(context: vscode.ExtensionContext) {
    const unread = new Unread(context.workspaceState, () => projects.redraw());
    const projects = new Projects(unread, message => { view.message = message; });
    const view = vscode.window.createTreeView('ctoAfTasks.list', {
        treeDataProvider: projects, manageCheckboxStateManually: true,
    });
    const editors = new TaskEditors(projects, task => unread.markSeen(task));

    let focused = vscode.window.state.focused;
    function setFocus(value: boolean): void {
        focused = value;
        projects.redraw();
    }

    function updateBadge(): void {
        const count = unread.update(projects.folders, view.visible, focused);
        view.badge = count ? {
            value: count, tooltip: `${count} unread task${count === 1 ? '' : 's'}`,
        } : undefined;
    }

    function changeExpansion(item: Project | Row, collapsed: boolean): void {
        if (!('task' in item) && unread.isCollapsed(item) !== collapsed) {
            unread.setCollapsed(item, collapsed);
            projects.redraw();
        }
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
        view, projects, editors, unread,
        projects.onDidChangeTreeData(updateBadge),
        view.onDidChangeVisibility(() => projects.redraw()),
        vscode.window.onDidChangeWindowState(state => setFocus(state.focused)),
        view.onDidCollapseElement(({element}) => changeExpansion(element, true)),
        view.onDidExpandElement(({element}) => changeExpansion(element, false)),
        vscode.workspace.registerFileSystemProvider('cto-af-task', editors, {isCaseSensitive: true}),
        vscode.workspace.onDidChangeWorkspaceFolders(() => projects.reload()),
        command('addHere', () => editors.fromSource('cursor')),
        command('fromSelection', () => editors.fromSource('selection')),
        command('find', async () => {
            const row = await findTask(projects);
            if (row) {
                await view.reveal(projects.currentRow(row), {select: true, focus: true});
            }
        }),
        command('refresh', () => projects.reload()),
        command<Project>('add', async item => {
            const project = await projects.chooseProject(item);
            if (project) {
                await editors.open(project);
            }
        }),
        command<Row>('openSource', async row => {
            if (row) {
                await openSource(projects.resolve(row.project).folder, row.task.description);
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
        return {projects, view, setFocus, changeExpansion};
    }
}
