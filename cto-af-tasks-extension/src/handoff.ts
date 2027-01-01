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

export function destination(agent: Agent, prompt: string) {
    if (agent.id === 'github.copilot-chat') {
        return {command: 'workbench.action.chat.open', options: {query: prompt, isPartialQuery: true}};
    }
    const codex = agent.id === 'openai.chatgpt';
    // The receiver parses the URI's decoded query as URLSearchParams.
    const query = 'prompt=' + encodeURIComponent(prompt) + (codex ? '&disable_auto_send=1' : '');
    return {uri: vscode.Uri.from({
        scheme: vscode.env.uriScheme, authority: agent.id, path: codex ? '/' : '/open', query,
    })};
}

export function currentPrompt(projects: Projects, row: Row): string {
    const project = projects.resolve(row.project);
    const task = project.list.get(row.task.id, {ifVersion: row.task.version});
    const prompt = `implement task ${task.id}`;
    return projects.folders.length > 1 ? `${prompt} in ${JSON.stringify(project.list.cwd)}` : prompt;
}

export async function sendTask(projects: Projects, row: Row): Promise<void> {
    const active = (id: string) => vscode.extensions.getExtension(id)?.isActive === true;
    const choices = activeAgents(active);
    if (!choices.length) {
        void vscode.window.showInformationMessage(
            'Open Codex, Claude Code or GitHub Copilot in this VS Code window, then try again.');
        return;
    }
    const agent = await vscode.window.showQuickPick(choices, {
        title: `Send task ${row.task.id} from ${row.project.folder.name}`,
        placeHolder: 'Choose a running assistant to prepare a prompt',
    });
    if (!agent) {
        return;
    }
    if (!active(agent.id)) {
        throw new Error(`${agent.label} is no longer running in this window.`);
    }

    // Recheck the selected snapshot after the picker, in case the ID was reused.
    const prompt = currentPrompt(projects, row);
    const target = destination(agent, prompt);
    let message = `If ${agent.label} didn't fill in the prompt, you can copy it instead.`;
    try {
        if (target.uri) {
            const uri = await vscode.env.asExternalUri(target.uri);
            if (!await vscode.env.openExternal(uri)) {
                message = `Could not open ${agent.label}.`;
            }
        } else {
            await vscode.commands.executeCommand(target.command, target.options);
            return;
        }
    } catch {
        message = `Could not open ${agent.label}.`;
    }
    // A successful URI open cannot confirm that the receiving version handled it.
    void vscode.window.showInformationMessage(message, 'Copy Prompt').then(async choice => {
        if (choice === 'Copy Prompt') {
            await vscode.env.clipboard.writeText(prompt);
        }
    });
}
