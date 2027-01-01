import type {Memento} from 'vscode';
import type {Task} from '@cto.af/tasks';
import type {Project} from './projects';

// Only keep UUIDs of live, seen tasks. Short IDs can be reused immediately.
export class Unread {
    private highlights = new Set<string>();
    private readonly counts = new Map<Project, number>();

    constructor(private readonly state: Memento) {}

    isCollapsed(project: Project): boolean {
        return this.state.get('collapsed:' + project.list.cwd, false);
    }

    setCollapsed(project: Project, collapsed: boolean): void {
        void this.state.update('collapsed:' + project.list.cwd, collapsed || undefined);
    }

    unreadIn(project: Project): number {
        return this.counts.get(project) ?? 0;
    }

    isNew(task: Task): boolean {
        return this.highlights.has(task.uuid);
    }

    markSeen(task: Task): void {
        const key = 'seen:' + task.cwd;
        const seen = this.state.get<string[]>(key, []);
        if (!seen.includes(task.uuid)) {
            void this.state.update(key, [...seen, task.uuid]);
        }
    }

    update(projects: readonly Project[], visible: boolean, focused: boolean): number {
        // The badge clears on viewing. Keep the corresponding rows marked
        // until the user leaves Tasks, even across edits and focus changes.
        this.counts.clear();
        const highlights = new Set<string>();
        let count = 0;
        for (const project of projects) {
            const viewing = visible && focused && (projects.length === 1 || !this.isCollapsed(project));
            let unread = 0;
            const key = 'seen:' + project.list.cwd;
            const saved = this.state.get<string[]>(key);
            const seen = new Set(saved);
            const live: string[] = [];
            for (const {task} of project.items) {
                const incoming = saved !== undefined && !seen.has(task.uuid);
                if (visible && (this.highlights.has(task.uuid) || (viewing && incoming))) {
                    highlights.add(task.uuid);
                }
                if (viewing || !incoming) {
                    live.push(task.uuid);
                } else {
                    unread++;
                }
            }
            count += unread;
            this.counts.set(project, unread);
            if (!saved || saved.length !== live.length || live.some(id => !seen.has(id))) {
                void this.state.update(key, live);
            }
        }
        // A refresh briefly empties the tree while it reopens the lists.
        if (!visible || projects.length) {
            this.highlights = highlights;
        }
        return count;
    }
}
