import {randomUUID} from 'node:crypto';
import * as vscode from 'vscode';
import {sourceLocation} from './source';
import type {Project, Projects, Row} from './projects';
import type {Unread} from './unread';

export interface Reference {
    uuid: string;
    version: string;
}

export class Sidebar implements vscode.WebviewViewProvider {
    private panel?: vscode.WebviewView;
    private pending?: string;
    private ready = false;
    badge?: vscode.ViewBadge;
    selected?: string;

    constructor(
        private readonly uri: vscode.Uri,
        private readonly projects: Projects,
        private readonly unread: Unread,
        private readonly report: (error: unknown) => void,
    ) {}

    get visible(): boolean {
        return Boolean(this.panel?.visible);
    }

    resolveWebviewView(panel: vscode.WebviewView): void {
        this.panel = panel;
        this.ready = false;
        const web = panel.webview;
        const media = vscode.Uri.joinPath(this.uri, 'media');
        const asset = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(media, name));
        web.options = {enableScripts: true, localResourceRoots: [media]};
        const listeners = [
            panel.onDidChangeVisibility(() => this.projects.redraw()),
            web.onDidReceiveMessage(message => this.receive(message).catch(this.report)),
        ];
        panel.onDidDispose(() => {
            for (const listener of listeners) {
                listener.dispose();
            }
            if (this.panel === panel) {
                this.panel = undefined;
                this.ready = false;
                this.projects.redraw();
            }
        });
        const nonce = randomUUID();
        web.html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('sidebar.css')}">
<title>Project Tasks</title></head>
<body><main aria-label="Project tasks"></main>
<script nonce="${nonce}" src="${asset('sidebar.js')}"></script></body></html>`;
        this.projects.redraw();
    }

    row(ref: Reference): Row {
        for (const project of this.projects.folders) {
            const row = project.items.find(item => item.task.uuid === ref.uuid);
            if (row && row.task.version === ref.version) {
                return this.projects.currentRow(row);
            }
        }
        throw new Error('This task changed or was removed. Try again.');
    }

    async receive(message: {action: string; cwd?: string; collapsed?: boolean} & Partial<Reference>): Promise<void> {
        const {action, uuid, version} = message;
        if (action === 'ready') {
            this.ready = true;
            this.projects.redraw();
        } else if (action === 'selected' && uuid === this.pending) {
            this.selected = uuid;
            this.pending = undefined;
        } else if (action === 'add' || action === 'collapse') {
            const project = this.projects.folders.find(item => item.list.cwd === message.cwd);
            if (project && action === 'add') {
                await vscode.commands.executeCommand('cto-af-tasks-extension.add', project);
            } else if (project && typeof message.collapsed === 'boolean') {
                this.changeExpansion(project, message.collapsed);
            }
        } else if (uuid && version && ['done', 'edit', 'send', 'openSource'].includes(action)) {
            await vscode.commands.executeCommand('cto-af-tasks-extension.' + action, {uuid, version});
        }
    }

    changeExpansion(project: Project, collapsed: boolean): void {
        this.unread.setCollapsed(project, collapsed);
        this.projects.redraw();
    }

    async reveal(row: Row): Promise<void> {
        this.pending = row.task.uuid;
        if (this.unread.isCollapsed(row.project)) {
            this.changeExpansion(row.project, false);
        }
        await vscode.commands.executeCommand('ctoAfTasks.list.focus');
        this.projects.redraw();
    }

    folder(project: Project) {
        return {
            name: project.folder.name,
            cwd: project.list.cwd,
            collapsed: this.projects.folders.length > 1 && this.unread.isCollapsed(project),
            unread: this.unread.unreadIn(project),
            tasks: project.items.map(({task}) => {
                const location = sourceLocation(task.description);
                return {
                    uuid: task.uuid, version: task.version, id: task.id,
                    text: location?.message ?? task.description,
                    github: Boolean(project.github),
                    source: Boolean(location),
                    fresh: this.unread.isNew(task),
                    tooltip: task.description,
                    author: task.author,
                    created: task.created,
                };
            }),
        };
    }

    get hoverDelay(): number {
        return vscode.workspace.getConfiguration('workbench.hover').get('delay', 500);
    }

    update(focused: boolean): void {
        const settings = vscode.workspace.getConfiguration('ctoAfTasks');
        const duration = settings.get('highlightDuration', 5000);
        const count = this.unread.update(this.projects.folders, this.visible && this.ready, focused, duration);
        this.badge = count ? {value: count, tooltip: `${count} unread task${count === 1 ? '' : 's'}`} : undefined;
        if (this.panel) {
            this.panel.badge = this.badge;
            if (this.ready && this.visible) {
                void this.panel.webview.postMessage({
                    folders: this.projects.folders.map(project => this.folder(project)),
                    status: this.projects.status,
                    lines: settings.get('previewLines', 3),
                    hoverDelay: this.hoverDelay,
                    reveal: this.pending,
                });
            }
        }
    }
}
