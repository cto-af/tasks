import {realpath, stat} from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import * as vscode from 'vscode';

export function sourceLocation(text: string) {
    const match = /(?:^|\n)\[Source\]\(([^#()\s]+)#L([1-9]\d*)(?:-L([1-9]\d*))?\)\s*$/u.exec(text);
    if (!match) {
        return;
    }
    const first = Number(match[2]);
    const last = Number(match[3] ?? match[2]);
    if (last < first || !Number.isSafeInteger(last)) {
        return;
    }
    try {
        const file = decodeURIComponent(match[1]);
        if (!isAbsolute(file) && !file.includes('\\') && !file.includes(':') &&
            !file.includes('\0') && !file.split('/').includes('..')) {
            const message = text.slice(0, match.index).replace(/[\r\n]+$/u, '');
            return {file, first, last, message};
        }
    } catch {
        // A manually edited link may have invalid percent escapes.
    }
}

export async function openSource(folder: vscode.WorkspaceFolder, text: string): Promise<void> {
    const location = sourceLocation(text);
    if (!location) {
        throw new Error('This task has no valid source location.');
    }
    const {file, first, last} = location;
    const root = folder.uri.fsPath;
    const path = resolve(root, file);
    // A relative path can still escape the workspace through a symbolic link.
    const target = await realpath(path).catch(() => undefined);
    if (!target) {
        throw new Error(`Cannot find source file: ${file}`);
    }
    const local = relative(await realpath(root), target);
    if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) {
        throw new Error('The source file is outside the task’s project.');
    }
    if (!(await stat(target)).isFile()) {
        throw new Error(`Not a source file: ${file}`);
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    const start = document.lineAt(Math.min(first, document.lineCount) - 1).range.start;
    const end = document.lineAt(Math.min(last, document.lineCount) - 1).range.end;
    const selection = new vscode.Selection(start, end);
    const editor = await vscode.window.showTextDocument(document, {selection});
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
