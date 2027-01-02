import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import * as vscode from 'vscode';
import type {Row} from './projects';
import {sourceLocation} from './source';

const run = promisify(execFile);

export function githubRemote(remotes: string, preferred = ''): string | undefined {
    let fallback: string | undefined;
    for (const line of remotes.split(/\r?\n/)) {
        const [name, url, direction] = line.split(/\s+/);
        if (direction !== '(fetch)' || (preferred && name !== preferred)) {
            continue;
        }
        const match = /^(?:git@github\.com:|(?:https?|git|ssh):\/\/(?:[^/\s]+@)?github\.com\/)([\w-]+)\/([\w.-]+?)\/?$/i.exec(url);
        if (!match) {
            continue;
        }
        const repo = match[2].replace(/\.git$/i, '');
        if (!repo || repo === '.' || repo === '..') {
            continue;
        }
        const slug = match[1] + '/' + repo;
        if (preferred || name === 'upstream') {
            return slug;
        }
        if (!fallback || name === 'origin') {
            fallback = slug;
        }
    }
    return fallback;
}

export interface Repository {
    slug: string;
    prefix: string;
}

export async function repository(folder: vscode.Uri): Promise<Repository | undefined> {
    try {
        const cwd = folder.fsPath;
        const {stdout} = await run('git', ['remote', '-v'], {cwd, timeout: 3000});
        const preferred = vscode.workspace.getConfiguration('ctoAfTasks', folder).get('issueRemote', '');
        const slug = githubRemote(stdout, preferred);
        if (slug) {
            const prefix = await run('git', ['rev-parse', '--show-prefix'], {cwd, timeout: 3000});
            return {slug, prefix: prefix.stdout.trimEnd()};
        }
    } catch {
        // Missing Git or a non-repository folder must not block local tasks.
        return undefined;
    }
}

interface Issue {
    title: string;
    body: string;
}

export function issueText(text: string, repo: Repository): Issue {
    const location = sourceLocation(text);
    const message = (location?.message ?? text).trimStart();
    const [first, ...rest] = message.split(/\r\n?|\n/);
    const title = first.trimEnd() || 'Review source';
    // Drop blank separators without stripping Markdown indentation.
    let body = rest.join('\n').replace(/^(?:[ \t]*\n)+/u, '');
    if (location) {
        const path = (repo.prefix + location.file).split('/')
            .map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
        const end = location.last === location.first ? '' : '-L' + location.last;
        const link = `[Source](https://github.com/${repo.slug}/blob/HEAD/${path}#L${location.first}${end})`;
        body = [body, link].filter(Boolean).join('\n\n');
    }
    return {title, body};
}

async function gh(args: string[], input?: string): Promise<string> {
    const executable = vscode.workspace.getConfiguration('ctoAfTasks').get('ghPath', 'gh') || 'gh';
    const result = run(executable, args, {
        timeout: input === undefined ? 3000 : 30000,
        env: {...process.env, GH_PROMPT_DISABLED: '1'},
    });
    result.child.stdin?.on('error', () => {
        // An early CLI exit closes stdin. The process result reports the failure.
    }).end(input);
    return (await result).stdout.trim();
}

export async function hasGh(execute = gh): Promise<boolean> {
    try {
        return (await execute(['--version'])).startsWith('gh version ');
    } catch {
        return false;
    }
}

export async function createIssue(repo: string, issue: Issue, execute = gh): Promise<number> {
    let output: string;
    try {
        output = await execute([
            'api', '--hostname', 'github.com', '--method', 'POST',
            `repos/${repo}/issues`, '--input', '-', '--jq', '.number',
        ], JSON.stringify(issue));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error('GitHub CLI (gh) is unavailable. Check ctoAfTasks.ghPath or refresh Tasks after installing gh.');
        }
        throw new Error(`GitHub CLI could not confirm issue creation. The task was kept. Check GitHub before retrying. ${error}`);
    }
    const number = Number(output);
    if (!Number.isSafeInteger(number) || number < 1) {
        throw new Error('Could not confirm the issue number. Check GitHub before retrying.');
    }
    return number;
}

export interface IssueHost {
    repository(folder: vscode.Uri): Promise<Repository | undefined>;
    confirm(repo: string, issue: Issue): Promise<boolean>;
    create(repo: string, issue: Issue): Promise<number>;
}

const github: IssueHost = {
    repository,
    async confirm(repo, issue) {
        const choice = await vscode.window.showWarningMessage(
            `Create an issue in ${repo} and remove the local task?`,
            {modal: true, detail: [issue.title, issue.body].filter(Boolean).join('\n\n')},
            'Create Issue');
        return choice === 'Create Issue';
    },
    create: createIssue,
};

export class IssueConverter {
    private readonly pending = new Set<string>();

    constructor(private readonly host: IssueHost = github) {}

    async convert(row: Row, current: () => Row, done: (item: Row) => void): Promise<string | undefined> {
        const {task, project} = row;
        const repo = project.github;
        if (!repo || this.pending.has(task.uuid)) {
            return;
        }
        this.pending.add(task.uuid);
        try {
            const issue = issueText(task.description, repo);
            if (!await this.host.confirm(repo.slug, issue)) {
                return;
            }
            const target = await this.host.repository(project.folder.uri);
            if (target?.slug !== repo.slug || target.prefix !== repo.prefix) {
                throw new Error('The GitHub remote changed. Refresh Tasks and try again.');
            }
            const checked = current();
            const number = await this.host.create(repo.slug, issue);
            const url = `https://github.com/${repo.slug}/issues/${number}`;
            try {
                done(checked);
            } catch {
                throw new Error(`Created ${url}, but could not remove the local task. Check it before retrying.`);
            }
            return url;
        } finally {
            this.pending.delete(task.uuid);
        }
    }
}
