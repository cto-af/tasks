# t: Tasks by @cto.af

Open the checklist in the Activity Bar to see the same tasks as
[`t`](https://www.npmjs.com/package/@cto.af/tasks) in your workspace folder.
The view follows changes from the CLI and other editors automatically.

Task text wraps to fit the sidebar and preserves line breaks. Set
`ctoAfTasks.previewLines` to change the maximum number of visible lines
per task (default 3). Use the arrow keys to move between tasks, **Enter**
to edit, and **Space** to complete the focused task.

After you first open Tasks in a window, the Activity Bar badge counts
unread tasks across workspace folders.
Opening Tasks in a focused window marks visible lists as read. A dot beside
the task ID marks new arrivals for five seconds by default. Set
`ctoAfTasks.highlightDuration` in milliseconds or use `0` to hide the dot
without affecting unread counts. Collapsed folders keep their unread
count on the badge until expanded.
Unread counts survive restarts. Existing tasks on first use and tasks you
add in this sidebar start as read.

- **Find Task** with the magnifying glass or the Command Palette. Search all
  open workspace folders with an FTS5 query such as `parser OR lexer` or
  `test*`. Select a result to reveal it in the sidebar.
- **Add** with **+** or press **⌃⌘T** on macOS or **Shift+Alt+T** on
  Windows and Linux from anywhere in VS Code. Type your task and save.
  Hover over **+** to see your current shortcut.
- **Add Task Here** by right-clicking in a project file with no text selected.
  Type your task above the source link to the current line, then save.
- **Create Task from Selection** by right-clicking selected text in a project
  file. The selected text comes first so it appears in the task list.
  The draft ends with a Markdown link labeled **Source** pointing to a
  location like `src/parser.ts#L12-L18`. Paths are relative to the workspace
  folder containing the file, which also owns the task.
- Hover over a task to see its **Source** link, which is hidden in the preview.
  Right-click the task and choose **Open Source Location**
  to select the recorded lines in the original file.
- **Edit** with the pencil beside a task. Save to apply changes.
- **Send Task to Assistant…** with the paper airplane beside a task.
  With one active assistant (Codex, Claude Code or GitHub Copilot), the
  draft goes straight to it without changing your saved preference. With
  several, choose one when your preferred assistant is unavailable or unset.
  VS Code saves explicit choices as `ctoAfTasks.assistant` in the folder’s
  `.vscode/settings.json`. With none running, choose **Copy Prompt**.
  The draft says `implement task X` and includes the folder in multi-root
  workspaces. The assistant needs the tasks skill and access to the same
  `t` database. Review the draft before submitting.
  Sending leaves the task open. If a prompt link is unsupported, choose
  **Copy Prompt** and paste it into the chat.
- Right-click a task and choose **Convert to GitHub Issue** to review the
  destination and content before posting. The first line becomes the title.
  The remaining text and any source link form the body. The folder must
  have a github.com Git remote. Tasks prefers `upstream`, then `origin`,
  then the first other GitHub remote. Set `ctoAfTasks.issueRemote` in the
  folder’s settings to use only that remote. If it is missing or points
  outside GitHub, the conversion command is hidden.
  Conversion uses GitHub CLI and is disabled when VS Code cannot find `gh`. If needed, set
  `ctoAfTasks.ghPath` in User Settings to the full executable path, such as
  `/opt/homebrew/bin/gh`. The extension checks the new path immediately.
  Sign in with
  `gh auth login`. Use **Refresh** after installing `gh` or changing remotes.
  Successful conversion removes the local task. Undo restores only the
  local task and leaves the GitHub issue open.
- **Complete** with the checkbox or **Mark Task as Done**. This removes the
  task immediately and frees its ID.
- Click **Undo Last Task Change** in the toolbar to undo the most recent
  addition, saved edit or completion. Undo history covers the last 100
  changes across folders in this window. Click **Redo Last Task Change**
  to reapply an undone change. Adding, saving or completing another task
  in this window clears redo history.
  Restoring a completed task preserves its author and creation time. If its
  ID was reused, the task gets another ID. Undo and redo skip conflicting changes
  and cannot restore a removal after its history has been pruned.
- Hover for the full description, creation time and author. The delay follows
  VS Code’s `workbench.hover.delay` setting. Use **Refresh** to reconnect
  if a watch stops.

Task editors open in Markdown mode and close after a successful manual
save by default. Set `ctoAfTasks.closeOnSave` to `false` to keep them open.
Auto Save and failed saves always leave the editor open. Press **Esc** to
close a task editor. VS Code prompts you if there are unsaved changes.
If a task changes elsewhere while you edit, the save fails and your draft
stays open. Copy your changes before reopening the task.

VS Code reports which extensions are active in this window. It cannot
confirm which folder or conversation an assistant has selected. Check the
destination before submitting, especially in multi-root workspaces.
Codex uses the system clipboard and VS Code’s Paste command to insert the
prompt into the current sidebar chat. If the composer does not receive
focus, click it and paste manually. Claude Code uses its
[documented prompt link](https://code.claude.com/docs/en/vs-code-settings).
Copilot opens the built-in Chat view with a draft.

Each workspace folder has its own list, ordered oldest first. Multi-root
workspaces group tasks by folder. Global tasks and nested directories are
excluded. To use the same list as an agent working at the repository root,
open that root as your workspace folder.

## Requirements

VS Code 1.151.1 or newer with a trusted filesystem workspace. The extension
bundles the tasks API. Installing the CLI separately is optional. The API
uses its usual database on the extension host, including any `T_DATABASE`
override inherited by VS Code. In remote workspaces this is the remote host.

## Development

Install dependencies with pnpm. Open this directory in VS Code and press F5
to launch the Extension Development Host. Run `pnpm test` for integration
tests in a temporary workspace with an isolated database. Set
`VSCODE_EXECUTABLE_PATH` to test an existing VS Code executable.
Run `pnpm package` with `vsce` available to build a self-contained VSIX.
