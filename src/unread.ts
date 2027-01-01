import type {Memento} from 'vscode';
import type {Task} from '@cto.af/tasks';
import type {Project} from './projects';

// Only keep UUIDs of live, seen tasks. Short IDs can be reused immediately.
export class Unread {
    constructor(private readonly state: Memento) {}

    markSeen(task: Task): void {
        const key = 'seen:' + task.cwd;
        const seen = this.state.get<string[]>(key, []);
        if (!seen.includes(task.uuid)) {
            void this.state.update(key, [...seen, task.uuid]);
        }
    }

    count(projects: readonly Project[], viewing: boolean): number {
        let count = 0;
        for (const project of projects) {
            const key = 'seen:' + project.list.cwd;
            const saved = this.state.get<string[]>(key);
            const seen = new Set(saved);
            const live: string[] = [];
            for (const {task} of project.items) {
                if (viewing || !saved || seen.has(task.uuid)) {
                    live.push(task.uuid);
                } else {
                    count++;
                }
            }
            if (!saved || saved.length !== live.length || live.some(id => !seen.has(id))) {
                void this.state.update(key, live);
            }
        }
        return count;
    }
}
