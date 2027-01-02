import type {Memento} from 'vscode';
import type {Task} from '@cto.af/tasks';
import type {Project} from './projects';

// Only keep UUIDs of live, seen tasks. Short IDs can be reused immediately.
export class Unread {
    private highlights = new Map<string, number>();
    private timer?: NodeJS.Timeout;
    private readonly counts = new Map<Project, number>();

    constructor(private readonly state: Memento, private readonly redraw: () => void) {}

    dispose(): void {
        clearTimeout(this.timer);
    }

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

    update(projects: readonly Project[], visible: boolean, focused: boolean, duration: number): number {
        // Keep each arrival's original start time across edits and refreshes.
        const now = Date.now();
        this.counts.clear();
        const highlights = new Map<string, number>();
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
                const start = this.highlights.get(task.uuid) ?? (viewing && incoming ? now : undefined);
                if (visible && start !== undefined && now - start < duration) {
                    highlights.set(task.uuid, start);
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
            clearTimeout(this.timer);
            if (highlights.size) {
                const next = Math.min(...highlights.values()) + duration;
                this.timer = setTimeout(this.redraw, next - Date.now());
            }
        }
        return count;
    }
}
