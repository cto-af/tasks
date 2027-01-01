import * as vscode from 'vscode';
import {explain} from './editor';
import type {Projects, Row} from './projects';

interface Match extends vscode.QuickPickItem {
    row: Row;
}

export function findTask(projects: Projects, picker = vscode.window.createQuickPick<Match>()): Promise<Row | undefined> {
    const title = 'Find Task';
    picker.title = title;
    picker.placeholder = 'Search workspace tasks with FTS5 (e.g. parser OR lexer)';
    picker.onDidChangeValue(value => {
        const query = value.trim();
        try {
            const rows = query ? projects.find(query) : [];
            picker.items = rows.map(row => ({
                label: row.task.description.replace(/\s+/gu, ' '),
                description: `${row.project.folder.name} · ${row.task.id}`,
                // FTS expressions need not literally occur in a matching task.
                alwaysShow: true,
                row,
            }));
            picker.title = query && !rows.length ? title + ' — No matches' : title;
        } catch (error) {
            picker.items = [];
            picker.title = title + ' — ' + explain(error);
        }
    });
    return new Promise(resolve => {
        picker.onDidAccept(() => {
            const item = picker.selectedItems[0] ?? picker.activeItems[0];
            if (item) {
                resolve(item.row);
                picker.hide();
            }
        });
        picker.onDidHide(() => {
            picker.dispose();
            resolve(undefined);
        });
        picker.show();
    });
}
