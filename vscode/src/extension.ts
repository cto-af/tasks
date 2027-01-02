import * as vscode from 'vscode';
import {IssueConverter, hasGh} from './github';
import {openSource} from './source';
import {findTask} from './find';
import {sendTask} from './handoff';
import {Sidebar, type Reference} from './sidebar';
import {TaskHistory} from './undo';
import {Unread} from './unread';
import {TaskEditors, explain} from './editor';
import {Projects, type Project, type Row} from './projects';

export async function activate(context: vscode.ExtensionContext) {
    const unread = new Unread(context.workspaceState, () => projects.redraw());
    const projects = new Projects();
    const view = new Sidebar(context.extensionUri, projects, unread, report);
    const issues = new IssueConverter();
    const history = new TaskHistory(projects, unread);
    const editors = new TaskEditors(projects, (after, before) => {
        unread.markSeen(after);
        history.record({before, after});
    });

    let ghCheck = 0;
    async function refreshGh(): Promise<void> {
        const check = ++ghCheck;
        const available = await hasGh();
        if (check === ghCheck) {
            await vscode.commands.executeCommand('setContext', 'ctoAfTasks.hasGh', available);
        }
    }

    async function refresh(): Promise<void> {
        await Promise.all([projects.reload(), refreshGh()]);
    }

    let focused = vscode.window.state.focused;
    function setFocus(value: boolean): void {
        focused = value;
        projects.redraw();
    }

    function resolve(item?: Row | Reference): Row | undefined {
        return item && 'uuid' in item ? view.row(item) : item;
    }

    function report(error: unknown): void {
        void vscode.window.showErrorMessage(explain(error));
    }

    function done(row: Row): void {
        const project = projects.resolve(row.project);
        try {
            history.record({before: project.list.remove(row.task)});
        } finally {
            projects.refresh(project);
        }
    }

    function command<T>(name: string, run: (item?: T) => Promise<void>): vscode.Disposable {
        return vscode.commands.registerCommand('cto-af-tasks-extension.' + name,
            (item?: T) => run(item).catch(report));
    }

    context.subscriptions.push(
        projects, editors, unread,
        vscode.window.registerWebviewViewProvider('ctoAfTasks.list', view, {
            webviewOptions: {retainContextWhenHidden: true},
        }),
        projects.onDidChange(() => view.update(focused)),
        vscode.window.onDidChangeWindowState(state => setFocus(state.focused)),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('ctoAfTasks.ghPath')) {
                void refreshGh();
            }
            if (event.affectsConfiguration('ctoAfTasks.issueRemote')) {
                void projects.reload();
            }
            if (event.affectsConfiguration('ctoAfTasks.previewLines') ||
                event.affectsConfiguration('ctoAfTasks.highlightDuration') ||
                event.affectsConfiguration('workbench.hover.delay')) {
                projects.redraw();
            }
        }),
        vscode.workspace.registerFileSystemProvider('cto-af-task', editors, {isCaseSensitive: true}),
        vscode.workspace.onDidChangeWorkspaceFolders(() => projects.reload()),
        command('addHere', () => editors.fromSource('cursor')),
        command('fromSelection', () => editors.fromSource('selection')),
        command('find', async () => {
            const row = await findTask(projects);
            if (row) {
                await view.reveal(projects.currentRow(row));
            }
        }),
        command('undo', async () => history.undo()),
        command('redo', async () => history.redo()),
        command('refresh', refresh),
        command<Project>('add', async item => {
            const project = await projects.chooseProject(item);
            if (project) {
                await editors.open(project);
            }
        }),
        command<Reference>('issue', async ref => {
            if (!ref) {
                return;
            }
            const url = await issues.convert(view.row(ref), () => view.row(ref), done);
            if (url && await vscode.window.showInformationMessage(`Created ${url}`, 'Open Issue')) {
                await vscode.env.openExternal(vscode.Uri.parse(url));
            }
        }),
        command<Row | Reference>('openSource', async item => {
            const row = resolve(item);
            if (row) {
                await openSource(projects.resolve(row.project).folder, row.task.description);
            }
        }),
        command<Row | Reference>('edit', async item => {
            const row = await projects.chooseRow(resolve(item));
            if (row) {
                await editors.open(row.project, row.task);
            }
        }),
        command<Row | Reference>('send', async item => {
            const row = await projects.chooseRow(resolve(item));
            if (row) {
                await sendTask(projects, row);
            }
        }),
        command<Row | Reference>('done', async item => {
            const row = await projects.chooseRow(resolve(item));
            if (row) {
                done(row);
            }
        }),
    );
    await refresh();
    if (context.extensionMode === vscode.ExtensionMode.Test) {
        return {projects, view, setFocus};
    }
}
