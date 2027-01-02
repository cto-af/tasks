# @cto.af/tasks

`t` keeps a task list for each directory and a global list for the current
user. It requires Node.js 26.1.0 or newer.

## Quick start

```bash
npm install -g @cto.af/tasks
t install
t add "Review the parser"       # Prints the new ID, starting at 0
echo "Update tests" | t add
t                             # List this directory's tasks, oldest first
t edit 0 "Review the parser and lexer"
t done 0
```

Each list reuses its lowest free base36 ID (`0`–`9`, `a`–`z`, `10`, …).
IDs are case-insensitive and convey neither age nor priority.

## Agent skill

The bundled [tasks skill](SKILL.md) **automatically records recommendations
as project tasks**. When an agent suggests two or more actions for you,
it reuses matching tasks, adds missing ones in dependency order and shows
the IDs alongside its suggestions. Ask for advice only to skip task creation.

The skill uses the project's top-level directory (the Git root when available).
Inside a Git repository, `t add` and `t a` use the nearest Git root. Use
`--no-git-root` to add to the current directory. Explicit `-C` and `-g`
still select the requested list. Other commands, including `t ls`, default
to the current directory.

## Commands

| Command | What it does |
| --- | --- |
| `t`, `t ls`, `t list` | List tasks. |
| `t add [text]`, `t a [text]` | Add a task from text or stdin and print its ID. |
| `t show <id>` | Show the full task with its directory, author and creation time. |
| `t edit [id] [text]` | Replace text or open an editor. Omit the ID to create a task. |
| `t del <id>...` | Remove tasks together. Aliases include `done`, `rm` and `d`. |
| `t mv <id> <dir>` | Move a task to an existing directory and print its new ID. |
| `t find <query>` | Search descriptions using [SQLite FTS5](https://www.sqlite.org/fts5.html#full_text_query_syntax). |
| `t count` | Count tasks. |
| `t which` | Print the SQLite database path. Set `T_DATABASE` to override it. |

Put options after the command. Use `t <command> --help` for details.

```bash
t add -g "Renew passport"     # Global list
t ls -C ../parser            # Another directory
t ls -al                     # All lists, with timestamps, authors and full text
t find 'par*'                # Word prefix
t find '"release notes"'     # Exact phrase
t ls -m > tasks.md           # Markdown checklist
t ls -j                      # JSON array
```

Use `-g` (`--global`), `-C` (`--directory`) or `-a` (`--all`) one at a time.
Commands that accept `-j` (`--json`) also accept `-m` (`--markdown`).
The editor defaults to `$EDITOR`, then `$VISUAL`, then `vi`.

## Scripting

Use `t add -f src/parser.ts --line 12 "Review parser"` to append a Markdown
source link for the VS Code sidebar. Relative filenames start in the current
directory (or the directory selected with `-C`). Links are stored relative
to the task list’s directory. The line defaults to 1. With `--batch`, each task gets the link.

Use `--batch` to add a JSON array of descriptions in one transaction.
Batch additions and multi-task deletions either succeed together or leave
the list unchanged.

```bash
echo '["Review the parser", "Update tests"]' | t add --batch -j
```

**IDs can be reused immediately.** To edit, move or delete a single task
safely, pass the version you reviewed. If the task changed or disappeared,
the command fails. This example uses `jq`.

```bash
task=$(t show 0 -j)
jq . <<< "$task"
t edit 0 --if-version "$(jq -r .version <<< "$task")" "Revised description"
```

The task's `uuid` follows it across moves. Its `author` stays the same,
while each change records its own `actor`. Set the writer with `--author`
or `T_AUTHOR`. The default is `$USER`.

## Changes and history

```bash
t revision                  # Latest revision across all lists
t changes -j --since 42     # Replay changes after revision 42 and exit
t watch -j --since 42       # Replay, then keep listening
t watch -j --initial        # Start with current tasks, then follow changes
```

By default, `t watch` reports new changes in the current directory.
Actions are `ad` (add), `ed` (edit) and `rm` (remove). A move produces
a removal and an addition. Use `-j` for one JSON object per change or
`-0` for NUL-terminated records.

Save the last processed revision to resume with `--since` in the same
scope. If that revision expires, rebuild from `t watch -j --initial`.

**The change log retains earlier text and deleted tasks until you prune it.**
Run `t prune --dry-run` to preview how many changes `t prune` would remove
across **all lists**. The default cutoff is 30 days. Use `--days 0` to
clear history while keeping current tasks.

## Installation

`t install` checks the database and configures `t completions` for Bash,
Zsh or Fish using `$SHELL`. Start a new shell to load completions.

If `code` is on your PATH or VS Code is in a standard macOS Applications
folder, `t install` also installs
[t: Tasks by @cto.af](https://marketplace.visualstudio.com/items?itemName=cto-af.cto-af-tasks)
from the VS Code Marketplace. Use `--no-vscode` to skip this step.

It installs the skill in `~/.agents/skills/tasks`, asking before creating
`~/.agents`. Use `--yes` to create it without prompting. Codex, Gemini CLI,
GitHub Copilot CLI and OpenCode automatically discover this shared skill.

If `~/.claude` exists, Claude Code gets an independent copy of `SKILL.md`
in `~/.claude/skills/tasks` even if you skip `~/.agents`. Only the shared
installation includes `agents/openai.yaml`. OpenCode prefers the shared
copy when both are installed.

Run `t install` again after upgrading. It preserves locally edited skill
files and reports their paths.

## TypeScript API

Install `@cto.af/tasks` in your project. Pass a task snapshot to a mutation
to guard against intervening changes or ID reuse.

```ts
import {Tasks} from '@cto.af/tasks';

using tasks = await Tasks.open();
const task = tasks.current.add('Review the parser');
tasks.current.edit(task, 'Review the parser and lexer');
```

Full [API documentation](http://cto-af.github.io/tasks/) is available.

[![Tests](https://github.com/cto-af/tasks/actions/workflows/node.js.yml/badge.svg)](https://github.com/cto-af/tasks/actions/workflows/node.js.yml)
[![codecov](https://codecov.io/gh/cto-af/tasks/graph/badge.svg?token=Yob5HnlH1x)](https://codecov.io/gh/cto-af/tasks)
