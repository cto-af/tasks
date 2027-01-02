# t: Tasks by @cto.af

Open **Tasks** in the Activity Bar to see your project's tasks alongside
your code. Add, edit, complete, undo, and redo changes from the sidebar.
The list updates automatically when you or an assistant use the
[`t` CLI](https://www.npmjs.com/package/@cto.af/tasks).

![Tasks sidebar beside distance.ts, with edit and send actions on the selected task](screenshots/tasks.png)

Each workspace folder has its own list. Open the repository root to see
the same tasks as the CLI. Global tasks and lists in subdirectories stay
separate. The Activity Bar badge counts unread tasks across open folders.

Requires VS Code 1.151.1 or newer and a trusted filesystem workspace.
The CLI is optional.

## Link tasks to code

Right-click in a file and choose **Add Task Here** or **Create Task from
Selection**. The Markdown draft includes a link to the original lines.
Use **Open Source Location** to jump back from the task.

![Markdown task editor with a Source link to lines 8–11 of distance.ts](screenshots/editor.png)

## Search across folders

**Find Task** searches every open folder using SQLite full-text search.
Try `map OR maps`, `trail*`, or an exact phrase like `"empty routes"`.

![Find Task showing three matches for map OR maps](screenshots/search.png)

## Share a task

- **Send Task to Assistant** prepares a prompt for Codex, Claude Code, or
  GitHub Copilot. It includes the task ID and version so the tasks skill can
  detect edits and reused IDs. The assistant needs the current skill and
  access to the same database. Check the destination before submitting.
- **Convert to GitHub Issue** uses the first line as the title and the rest
  as the description. It requires a GitHub remote and an authenticated
  [GitHub CLI](https://cli.github.com/). Creating the issue removes the
  local task. Undo restores the task and leaves the issue open.

## Settings

Search for `@ext:cto-af.cto-af-tasks` in VS Code Settings.

| Setting | Default | Effect |
| --- | --- | --- |
| `ctoAfTasks.previewLines` | `3` | Maximum lines per task in the sidebar. |
| `ctoAfTasks.highlightDuration` | `5000` | Milliseconds to show the new-task dot. Use `0` to hide it without changing unread counts. |
| `ctoAfTasks.closeOnSave` | `true` | Close the task editor after a successful manual save. Auto Save leaves it open. |
| `ctoAfTasks.assistant` | Unset | Preferred assistant for this folder. When several are running, VS Code remembers your choice. |
| `ctoAfTasks.issueRemote` | Unset | Use only the named remote for this folder. By default, prefer `upstream`, then `origin`, then the first other GitHub remote. |
| `ctoAfTasks.ghPath` | `gh` | GitHub CLI executable on the extension host. Set the full path if needed. |

Task tooltips use VS Code's `workbench.hover.delay`. The extension uses
the CLI's database on the extension host, including any `T_DATABASE`
environment override. In remote workspaces, this is the remote machine.

## Development

Install dependencies with pnpm, open `vscode/` in VS Code, and press F5.
Run `pnpm test` for integration tests and coverage, or `pnpm package` with
`vsce` installed to build a VSIX. To test that package in an isolated
VS Code profile, set `TASKS_VSIX` to its path and run `pnpm test:vsix`
with `unzip` available.
