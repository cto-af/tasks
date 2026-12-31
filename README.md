# @cto.af/tasks

`t` keeps a task list for each working directory and a global list for the
current user. Requires Node.js 26.1.0 or newer.

## Agent skill

The package includes the [`tasks` skill](SKILL.md). Its primary purpose is
to **turn recommendations into project tasks automatically**. When an agent
uses the skill and recommends two or more actions for you, it checks the
project's list, adds missing tasks in dependency order, and
shows each task ID beside its recommendation. You don't need to ask it
to save them separately.

The skill uses the **project’s top-level directory** unless you explicitly
choose another scope. In Git, it runs `git rev-parse --show-toplevel` so
work in any subdirectory shares the same list. Outside Git, it uses the
project root identified by you or the workspace. The CLI itself still
defaults to the current directory.

For example, if the agent recommends adding a regression test and then fixing
a bug, it records the test first. If the test already has a task, the agent
reuses its ID and adds only the fix. Ask for advice only if you want to
skip task creation.

The skill also follows changes during a session and reports which verified
tasks it closes. Agents identify their writes through `T_AUTHOR`, using
a stable name such as `CODEX` or `CLAUDE`. You can set `T_AUTHOR` to
choose a different label.

## Installation

```sh
npm install -g @cto.af/tasks
```

## Quick start

```sh
t add "Review the parser changes"
echo "Update tests" | t add
t add -g "Renew passport"
t
t ls --all
t show 0
t edit 0 "Review the parser and lexer"
t done 0
```

## Commands

| Command | Behavior |
| --- | --- |
| `t`, `t ls`, `t list` | Show the current directory's tasks, oldest first. |
| `t add [description]`, `t a [description]` | Print the new ID. Omit the description to read stdin until EOF. |
| `t add --batch [json]` | Create tasks together from a JSON array or stdin. |
| `t show <id>` | Show the full text, creation time, author and directory. |
| `t edit` | Open a blank editor to create a task and print its new ID. |
| `t edit <id> [description]` | Replace the text or open `$EDITOR` (fallbacks are `$VISUAL` and `vi`). |
| `t del <id>...`, `t done <id>...`, `t rm <id>...`, `t d <id>...` | Remove tasks from the active list. If any ID is missing, keep them all. |
| `t find <query>` | Search descriptions with SQLite FTS5. |
| `t changes [--since <revision>]` | Print recorded changes after a revision and exit. |
| `t watch` | Print additions, edits and removals. Stop with Ctrl-C. |
| `t prune [--days <days>] [--dry-run]` | Remove old changes across every list or preview the count. |
| `t revision` | Print the latest database-wide change number. |
| `t which` | Print the absolute SQLite database path without opening it. |
| `t count` | Print the number of tasks. |
| `t mv <id> <dir>` | Move to an existing directory, keeping the creation time. Print the destination ID. |

The editor command accepts arguments such as `code --wait`. Quote paths
containing spaces. The editor runs directly, without shell expansion.

Use `t add -- "-starts with a dash"` for leading dashes. Embedded newlines
are preserved. Trailing line breaks are removed and blank tasks are rejected.

Each list reuses its lowest free base36 ID, starting at `0` and continuing
through `9`, `a` to `z`, then `10`. Input accepts either case. IDs carry no
priority or age information. Deleted tasks remain in the change log.

## Batch creation

```bash
echo '["Review the parser", "Update tests"]' | t add --batch -j
t add --batch -g '[{"description":"Renew passport"}]'
```

Each array element must be a nonblank string or an object containing only
a `description` string. The whole batch shares one scope and writer. If any
entry fails, no tasks or changes are committed and no IDs are printed.

By default, each new ID prints on its own line. With `-j`, the result is
always an array of full tasks in input order, even for one task. An empty
array creates nothing. Without `--batch`, JSON text remains a single task.

## Authors and mutation results

Tasks keep their original `author` through edits and moves. Change records
also include `actor`, the writer responsible for that particular event.
The writer defaults to `$USER`. Set `T_AUTHOR` for a session or use
`--author <name>` on a single mutation to override both variables.
These are self-reported names. Unknown identities appear as JSON `null`.

```bash
t add -j "Review the release notes"
t edit -j --author CODEX 0 "Review the updated release notes"
T_AUTHOR=CODEX t done -j 0
```

With `-j`, add, edit, move and delete print the same task object as
`t show -j`. You get the committed task after an add, edit or move, and
its last state before a deletion. Deleting multiple tasks prints a JSON
array in argument order. A failed transaction prints no results.

## Markdown output

Use `-m` or `--markdown` on any command that accepts `--json`. For example,
`t ls -m > tasks.md` exports the current list as a Markdown checklist.

```markdown
- [ ] `0` Review the parser
- [ ] `1` Update the release notes
```

Descriptions are literal text. Line breaks become `<br>` so multiline tasks
stay in one item. Use `-a` to include scopes and `-l` for timestamps and
authors or change actors. `show` includes both by default. Deletions print
checked items. Changes and watch include the action, and `which` prints
the path as inline code. Markdown conflicts with `--json` and `--ids`.

## Conditional changes

Task JSON from `show`, `list`, `find`, `changes` and `watch` includes an immutable
`uuid` and an opaque `version`. The UUID stays with the task across moves.
The version changes when the description, directory or short ID changes.

Use the version from the task you reviewed to guard an edit, move or
single-task deletion. This Bash example uses `jq` to extract the version.

```bash
task=$(t show 0 --json)
jq . <<< "$task"
task_version=$(jq -r .version <<< "$task")
t edit 0 --if-version "$task_version" "Revised description"
```

If the task changed or its ID was reused, the command exits with an error
and leaves the list unchanged. Read the task again before retrying.
`del`, `rm`, `d`, `done` and `mv` accept the same flag. Without it, short IDs
continue to refer to the current task in the selected list.

## TypeScript API

Open one `Tasks` instance and choose a `TaskList` through `tasks.current`,
`tasks.global` or `await tasks.directory(path)`. Each mutation runs in its own
transaction and returns the affected task. Task IDs are base36 strings,
just like CLI IDs. Inputs accept either case and results use lowercase.
For example, `project.get('10')` looks up the task after `'z'` in ID order.
Numeric IDs are rejected. Revision numbers remain integers.

Task objects are read-only snapshots, frozen at runtime. Edits and moves
return a new snapshot and leave earlier ones unchanged. You can reorder
result arrays without changing the tasks or their stored order.

The API returns `Task.created` and `TaskChange.changed` as ISO 8601 UTC
strings with millisecond precision, such as `2026-01-02T03:04:05.006Z`.
Edits and moves preserve the original creation time. Each change records
its own timestamp. All `TaskChange` properties are read-only in TypeScript.

```ts
import {Tasks} from '@cto.af/tasks';

using tasks = await Tasks.open({author: 'alice'});
const project = tasks.current;
const task = project.add('Review the parser');
const updated = project.edit(task, 'Review the parser and lexer');
const moved = project.move(updated, tasks.global);
tasks.global.remove(moved);
```

- `tasks.current` captures the working directory when you call `Tasks.open()`.
  `await tasks.directory(path)` resolves an existing directory relative to
  that starting directory. `tasks.global` selects the global list.
- `tasks.all` is a read-only view across lists. Every view supports
  `count()`, `list()`, `find(query)`, `snapshot()`, `changes({since})` and
  `watch(options)`.
  Use `tasks.revision()` and `tasks.prune()` for database-wide operations.
- A single `TaskList` also supports `get(id)`, `add(text)`, `edit(ref, text)`,
  `move(ref, destination)` and `remove(ref)`. Move between lists on the
  same instance.
- `addMany(texts)` and `removeMany(refs)` are atomic and return tasks in input
  order. Removals return the task state immediately before deletion.

Use `list.tryGet(id)` when a task may be missing. It returns `undefined`
where `list.get(id)` throws `TaskNotFoundError`. Both accept `{ifVersion}`
and throw on version conflicts, invalid IDs, or a closed connection.

Use `tasks.listFor(task)` to act on a result from `tasks.all`. It selects the
snapshot's stored list synchronously, even if the directory no longer exists.
For example, `tasks.listFor(task).remove(task)` checks that the reviewed task
still occupies that ID in its original list.

**Pass a task snapshot to protect a decision you made earlier.** A
`TaskRef` is a base36 ID or a snapshot containing `cwd`, `id`, `uuid` and
`version`. The list checks the snapshot inside the write transaction, even
when moving a task to its current list. If the task changed, disappeared,
or had its ID reused, the operation throws `VersionConflictError`.
A snapshot from another scope is rejected. A single conflict rolls back
the entire batch, which can contain both IDs and snapshots.

A bare ID targets the current occupant of that ID. To supply a saved
version explicitly, pass `{ifVersion}` to `get`, `edit`, `move` or `remove`
as the final argument. An explicit guard cannot override a stale snapshot.

All views and watchers share one connection, including when you pass
`{file: ':memory:'}`. Leaving the `using` block or calling `tasks.close()`
stops watchers and closes the connection. The connection stays private
to the `Tasks` instance.

`Tasks.open({file, author})` accepts an optional filename and writer identity.
Each method rejects unknown option names with a `TypeError`. For example,
`prune({days: 0, dryrun: true})` fails before deleting history because the
option is spelled `dryRun`.

Use `databasePath()` to resolve the default filename without opening a connection.
To preview a 90-day retention period, call
`tasks.prune({days: 90, dryRun: true})`.

### Queries and change streams

Use the same view to query a list, replay its history, and follow changes.
`view.find(query)` is shorthand for `view.list({search: query})`.
Use `view.count({search: query})` to count the same FTS5 matches without
loading or sorting tasks. Omit the filter to count every task in the view.

`view.changes({since})` returns a `TaskChanges` batch with `{changes, revision}`
from one read transaction. The array contains matching changes after
`since` in revision order. The database-wide cursor can advance even when
only other lists changed and the array is empty. After processing the batch,
resume from its `revision`. Reading `tasks.revision()` separately could skip
a concurrent write.

`view.watch({since})` replays the same records and continues with live changes.

Use `watch({initial: true})` to emit current tasks before following changes,
or `watch({since})` to replay history. Without either option, watching starts
at the database revision captured on first iteration. The optional
`onReady()` callback runs once after that initial read and before the first
event, even when there are no matches. Pass an `AbortSignal` as `signal`
to stop watching.

`watch()` validates options immediately. It rejects `initial: true` together
with `since`. The `poll` interval must be an integer from 1 through
2,147,483,647 milliseconds and defaults to 500.

Use `view.snapshot()` to load a list and its database-wide revision in
one read transaction. The returned `TaskSnapshot` includes a valid cursor
even for an empty list. Pass that revision to `changes` or `watch` to
receive changes committed after the snapshot, including any that arrived
while you were processing the initial tasks.

```ts
using tasks = await Tasks.open({file: ':memory:'});
const view = tasks.current;
const {tasks: initial, revision: since} = view.snapshot();
console.log(initial);
view.add('Review parser');

for await (const event of view.watch({since})) {
  console.log(event.action, event.task.description);
  break;
}
```

`view.snapshot({search})` accepts the same filter as `view.list({search})`.
The filter applies only to the snapshot. Replay and watch include every
change in the selected scope. Keep the `Tasks` instance open while iterating.
Ending a stream leaves the connection available for other operations.

### Handling errors

Import the following errors from `@cto.af/tasks` and use `instanceof` to
distinguish them. All extend `TaskError`.

| Error | Details |
| --- | --- |
| `TaskNotFoundError` | No task occupies `id` in `cwd`. |
| `TaskScopeError` | A snapshot belongs to another list or a move destination belongs to another connection. |
| `TasksClosedError` | The owner has closed the connection. Open a new `Tasks` instance to resume work. |
| `VersionConflictError` | For `id` in `cwd`, compare `expected` with `actual`. The latter is null if the reviewed task disappeared. |
| `UnsupportedSchemaError` | The database schema version is `actual`. The library supports `supported`. |
| `ExpiredRevisionError` | The requested `since` cursor predates the `minimum` retained cursor. |

Invalid arguments such as empty descriptions or incompatible watch options
raise `TypeError`. Numeric values outside the supported range raise
`RangeError`. Calling `close()` repeatedly is safe. Active watchers finish
when the connection closes.

After `ExpiredRevisionError`, replace local state with `view.snapshot()`
and resume from its `revision`.

On a conflict, read the task again and check its UUID and description
before deciding whether to retry. A different task can reuse the same ID.

## Revisions

A new database starts at revision zero. Each addition, edit or removal
gets a database-wide revision number in the same transaction as the task
change. A move produces two revisions, one for each affected list.
No-op edits and rolled-back transactions leave the revision unchanged.

The change log retains task text, including earlier edits and removed
tasks, until you prune it. Removing a task frees its ID immediately.

Use `tasks.revision()` to read the database-wide cursor. Call
`view.changes({since})` to read subsequent changes in revision order for
the selected list, or `tasks.all.changes({since})` for all lists.
Keep using the per-task `version` token for conditional updates.

## Pruning history

`t prune --dry-run` prints how many changes are older than 30 days.
Use `--days` to choose a whole number of 24-hour periods. For example,
`t prune --days 90` removes older records and prints the number removed.
`--days 0` clears all recorded changes. Pruning runs only on request.
It applies to **every directory and the global list**.

Pruning removes a contiguous prefix of history. It leaves current tasks,
their versions, and the database revision intact. SQLite can reuse the
space. The database file need not shrink.

If a saved revision is older than the last removed revision, `changes`
and `watch` exit with an error on stderr giving the minimum valid cursor.
This also applies to a running watcher that falls behind. The API throws
`ExpiredRevisionError` with `since` and `minimum` fields. A cursor equal to
the minimum is valid because replay excludes the cursor itself.

After expiration, discard your cached list and restart with
`t watch -j --initial` in the same scope. Snapshot records preserve their
original revisions, which can predate the retained log. For a durable
checkpoint, capture `t revision` before starting the snapshot and replay
from that number after a restart. Apply repeated updates by UUID.

## Changes and watch

`t changes --since 42` prints each recorded change after revision 42 and
exits. Omit `--since` to read all retained history. Both `changes` and
`watch` use the same scope flags and output format.

To resume synchronization, save the last successfully processed JSON
`revision` for your scope. Run `t watch -j --since 42` to replay missed
changes immediately and keep listening. The saved revision is excluded.

For a fresh local copy, `t watch -j --initial` first emits one `ad` per
current task in order of its latest revision, then follows new changes.
The snapshot uses each task's latest change time and revision. An empty
list emits nothing until a task is added. Choose either `--initial` or
`--since`.

`t watch` skips the initial list and reports changes in the
current directory. Use `-g` for global tasks, `-C` for another directory or
`--all` for every list.

Each record contains the ID, action and full description, including embedded
newlines. `ad` and `ed` show the new text. `rm` shows the text at deletion.
`-l` inserts the creation timestamp and change actor after the action. Fields are
separated by two spaces. `-0` (`--null`) replaces the final newline with
a NUL byte. Use `-j` for one JSON object per change, including
`action`, `cwd`, `revision` and the change timestamp `changed`.

```bash
t watch -gl
t watch --all -0 | while IFS= read -r -d '' task; do
    printf '%s\n' "$task"
done
```

Use `t watch --timeout 10000` to watch for ten seconds and exit successfully.
Changes do not reset the timer. Without a timeout, watch runs until interrupted.

Watch checks for changes every 500 ms by default. Use `t watch --poll 100`
to check every 100 ms. The interval must be a positive integer in milliseconds.
Watch reads every committed change since it started, including tasks
added and removed between polls. A move produces `rm` in the source list and `ad` in the
destination list.

## Search

`t find` matches whole words, ignoring case and diacritics. Use a trailing
`*` for prefixes. For example, `parse` alone no longer matches `parser`.
Quote the query in Bash so the shell passes it as one argument.

```bash
t find 'par*'
t find 'parser AND regression'
t find -g '"release notes"'
t find -a '(parser OR compiler) NOT documentation'
```

Use uppercase Boolean operators. Adjacent words imply AND. Results follow
the same scope and oldest-first order as `t ls`. See the
[FTS5 query syntax](https://www.sqlite.org/fts5.html#full_text_query_syntax).

## Scope and output

Put options after the command name, as in `t add -g "Renew passport"`.
With no command, options apply to `list`, so `t -lg` works like `t ls -lg`.
Use `t <command> --help` to see its options.

Terminal output highlights IDs and scopes and dims timestamps. Set
`NO_COLOR=1` to disable styling. Pipes, JSON, Markdown and `--ids` omit terminal styling.

- `-g, --global` selects the global list from any directory.
- `-C, --directory <path>` selects a different working directory.
- `-a, --all` includes every list for list, find, count, changes and watch. Choose only one
  of these three scope options.
- `-l, --long` shows creation times and full descriptions. List and find show
  the original author. Changes and watch show who made the change.
  Unknown names appear as `-`.
  The compact view marks multiline tasks with an ellipsis.
- `-j, --json` prints full task objects for list, find and show. Global
  tasks have a null `cwd`. Changes and watch print one object per change. Which prints
  a JSON path. Mutations print the affected tasks as described above.
- `-q, --quiet` suppresses confirmation output from add, move and edit.
- `t ls --ids` prints one ID per line.

SQLite stores creation and change times in UTC. CLI output uses ISO 8601
with the local offset for that instant in the computer's current timezone.
The default database is `tasks/tasks.db` under the data directory from
`envPaths('@cto.af')`. Set `T_DATABASE` to override the file path.

## Shell completion

Run `t completions` to print the script for the shell named by `$SHELL`.
An unset or unsupported shell causes an error. If your current shell differs
from your login shell, override the variable with e.g. `SHELL=bash t completions`.

For Bash or Zsh, add this to your startup file (after `compinit` in Zsh).

```sh
source <(t completions)
```

For Fish, add `t completions | source` to `~/.config/fish/config.fish`.

## Development

Run `pnpm test` for the Node test suite with c8 coverage. The full build
also generates API documentation, runs ESLint and checks package contents.

## Benchmarks

Run `pnpm benchmark` with Node.js 26.9 or newer. The script compiles the
project and uses `@cto.af/bench` with Node's experimental benchmark runner.

Each database starts with two directories and one global list, with 10 or
1,000 tasks per list. Each task has an author. Read benchmarks start with
one change record per task.

- Reads cover ID lookup, full-text search, counting, listing and atomic
  snapshots by scope.
- Synchronization covers the latest revision, an idle poll, resuming with
  one matching change, and replaying directory or database history.
- Watch startup reads an initial directory snapshot from a temporary
  SQLite file. Timing includes opening and closing the connection and
  consuming the snapshot, excluding the polling delay.
- Writes cover a version-guarded edit, a move to another directory and
  back, and adding then deleting a task. Dense IDs start at zero with no
  gaps. The other directory has ID 1 free. Each public mutation commits
  separately. Writes use a separate database, and the suite prunes its
  history outside each timed batch.

Only watch startup uses a file. Other cases run in memory. All rates
exclude CLI startup and terminal I/O.

### Timestamp representation

The paired timestamp benchmarks call `TaskList.list()`, then copy and freeze
each result so both cases pay the same copying cost. The `string` cases
keep the stored UTC text. The `Instant` cases parse it on every read.
The `local ISO` cases also format every timestamp
as the CLI does, and `API JSON` measures reading and serializing the raw
API results with `JSON.stringify`.

The API keeps UTC strings for `created` and `changed`. Parsing on demand
avoids work for callers that ignore timestamps and preserves trailing
fractional zeros in JSON. Use `Temporal.Instant.from(task.created)` when
you need an instant.

Successful full local runs compare against and update
`benchmarks/results.json`. Compare runs on the same machine and Node version.
