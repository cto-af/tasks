import * as vscode from 'vscode';
import type {Projects, Row} from './projects';

const agents = [
    {label: 'Codex', id: 'openai.chatgpt'},
    {label: 'Claude Code', id: 'anthropic.claude-code'},
    {label: 'GitHub Copilot', id: 'github.copilot-chat'},
] as const;

type Agent = typeof agents[number];

export function activeAgents(active: (id: string) => boolean): Agent[] {
    return agents.filter(agent => active(agent.id));
}

export async function chooseAssistant(
    folder: vscode.WorkspaceFolder,
    choices: readonly Agent[],
    pick: () => Thenable<Agent | undefined>,
): Promise<Agent | undefined> {
    // Only an explicit choice should change the project's preference.
    if (choices.length <= 1) {
        return choices[0];
    }
    const config = vscode.workspace.getConfiguration('ctoAfTasks', folder.uri);
    const preferred = config.get<string>('assistant');
    const running = choices.find(agent => agent.id === preferred);
    if (running) {
        return running;
    }

    const selected = await pick();
    if (selected) {
        try {
            await config.update('assistant', selected.id, vscode.ConfigurationTarget.WorkspaceFolder);
        } catch (error) {
            void vscode.window.showWarningMessage(
                `Could not save the assistant for ${folder.name}. Using ${selected.label} this time. ${error}`);
        }
    }
    return selected;
}

export function destination(agent: Agent, prompt: string) {
    if (agent.id === 'github.copilot-chat') {
        return {command: 'workbench.action.chat.open', options: {query: prompt, isPartialQuery: true}};
    }
    if (agent.id === 'openai.chatgpt') {
        return {codexDraft: prompt};
    }
    return {uri: vscode.Uri.from({
        scheme: vscode.env.uriScheme, authority: agent.id, path: '/open',
        query: 'prompt=' + encodeURIComponent(prompt),
    })};
}

// Codex URI navigation replaces the current conversation. Focus the existing
// sidebar directly and let VS Code route Paste to the focused webview.
export async function pasteCodexDraft(prompt: string, host = {
    copy: (text: string) => vscode.env.clipboard.writeText(text),
    run: (command: string) => vscode.commands.executeCommand(command),
    focused: () => vscode.window.state.focused,
}): Promise<void> {
    await host.copy(prompt);
    await host.run('chatgpt.sidebarSecondaryView.focus');
    if (host.focused()) {
        await host.run('editor.action.clipboardPasteAction');
    }
}

export function currentPrompt(projects: Projects, row: Row): string {
    const project = projects.resolve(row.project);
    const task = project.list.get(row.task.id, {ifVersion: row.task.version});
    const prompt = `implement task ${task.id}`;
    return projects.folders.length > 1 ? `${prompt} in ${JSON.stringify(project.list.cwd)}` : prompt;
}

export async function offerCopy(message: string, prompt: () => string, host = {
    ask: (text: string) => vscode.window.showInformationMessage(text, 'Copy Prompt'),
    copy: (text: string) => vscode.env.clipboard.writeText(text),
}): Promise<void> {
    if (await host.ask(message) === 'Copy Prompt') {
        await host.copy(prompt());
    }
}

const assistantHost = {
    active: (id: string) => vscode.extensions.getExtension(id)?.isActive === true,
    pick: (choices: readonly Agent[], title: string) => vscode.window.showQuickPick(choices, {
        title, placeHolder: 'Choose a running assistant to remember for this folder',
    }),
    copy: offerCopy,
    async draft(prompt: string) {
        await pasteCodexDraft(prompt);
        vscode.window.setStatusBarMessage('Task prompt copied. Paste in Codex if the draft is empty.', 5000);
    },
    open: async (uri: vscode.Uri) => vscode.env.openExternal(await vscode.env.asExternalUri(uri)),
    run: (command: string, options: unknown) => vscode.commands.executeCommand(command, options),
};

export async function sendTask(projects: Projects, row: Row, host = assistantHost): Promise<void> {
    const choices = activeAgents(host.active);
    const copy = (message: string) => host.copy(message, () => currentPrompt(projects, row));
    if (!choices.length) {
        return copy('No supported assistant is running in this VS Code window.');
    }
    const {folder} = projects.resolve(row.project);
    const agent = await chooseAssistant(folder, choices, () =>
        host.pick(choices, `Send task ${row.task.id} from ${folder.name}`));
    if (!agent) {
        return;
    }
    if (!host.active(agent.id)) {
        return copy(`${agent.label} is no longer running in this window.`);
    }

    // Recheck the selected snapshot after the picker, in case the ID was reused.
    const prompt = currentPrompt(projects, row);
    const target = destination(agent, prompt);
    let message = `If ${agent.label} didn't fill in the prompt, you can copy it instead.`;
    try {
        if (target.codexDraft !== undefined) {
            await host.draft(target.codexDraft);
            return;
        }
        if (target.uri) {
            if (!await host.open(target.uri)) {
                message = `Could not open ${agent.label}.`;
            }
        } else {
            await host.run(target.command, target.options);
            return;
        }
    } catch {
        message = `Could not open ${agent.label}.`;
    }
    // A successful URI open cannot confirm that the receiving version handled it.
    return copy(message);
}
