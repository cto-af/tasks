# @cto.af/tasks

Node.js 26.1.0+, TypeScript ESM, pnpm. Edit `src/cli.ts` (Commander) for the CLI,
`src/index.ts` for `Tasks`, pruning and public exports, and `src/tasklist.ts`
for single-list operations. `src/storage.ts` owns SQLite connection
setup, schema and shared helpers. Keep `Task` and `TaskRef` in `src/task.ts`.
Define other types alongside their implementations and re-export public
types from `src/index.ts`.
`src/query.ts` defines `TaskQuery` and `Query`. `TaskList` inherits its read
methods from `Query`, which also backs `tasks.all`.
Use the scoped methods in tests and benchmarks.
Keep connections private to `Tasks`. The installed `t` runs generated `lib/cli.js`.

## Development

- Run `gh actions-lock` after every change to a GitHub Actions workflow or action.
- `pnpm ts` compiles and sets the executable bit via `postts`.
- `pnpm test` runs compiled `node:test` tests with c8. `pnpm build` also
  runs TypeDoc, ESLint and `npm pack --dry-run`.
- For manual checks, export `T_DATABASE="$(mktemp -d)/tasks.db"` before
  running `./lib/cli.js`. Use one temporary file across invocations.
  See `test/cli.test.ts` for CLI tests, `test/index.test.ts` for public API tests
  and `test/database.test.ts` for SQLite internals.
- Keep README and Bash/Zsh/Fish scripts in `completions/` in sync with commands.
  Completions rely on `t ls --ids` printing one ID per line.

## CLI contracts

- Register options on the commands that use them. `taskCommand()` adds
  scope flags. Keep clustered flags like `ls -lg`, `ls -gl` and `watch -j0`
  on the same Commander command. Put flags after explicit command names.
- `t` defaults to `list` (`ls`). Scope is the exact working directory
  except that `add` and `a` default to the nearest Git root unless
  `--no-git-root`, `-C` or `-g` is given.
  `-C` selects another directory, `-g` the user's global list, and `-a`
  all lists including global. These options are mutually exclusive.
- `add` (alias `a`) without an argument reads stdin to EOF. Preserve embedded newlines,
  strip trailing line breaks and reject blank text. Add and move print the
  allocated ID by default. Keep stdout scriptable.
- `add --batch` validates the entire JSON array before one write transaction.
  With `-j` it always returns an array in input order.
- Store creation times in UTC. Display ISO 8601 in the current timezone
  using the offset at creation, including in JSON. Preserve creation time
  on edit and move. List oldest first, breaking ties by rowid.

## Storage invariants

- Keep a synthetic SQLite database with tasks and change history for each
  schema version in `test/fixtures/<version>.db`. Test against temporary
  copies. When migrations are added, verify version, task identity, history,
  contents, SQLite integrity and FTS5 after upgrading each older fixture.
- Published v0.0.2 uses schema version 0. Future schema changes require
  an in-app migration. Update `PRAGMA user_version` in the same transaction
  as the schema changes and preserve the published fixtures.
- SQLite triggers append task snapshots to `task_changes` in the same
  transaction as each mutation. Revisions are database-wide. A move
  records `rm` then `ad`. Changes and watch use exclusive
  `--since` cursors. Watch `--initial` emits current tasks as additions at
  their latest revisions before following changes after the snapshot.
- Prune only a database-wide prefix. SQLite AUTOINCREMENT preserves the
  head across full pruning. Keep live revision metadata in `task_baseline`
  for initial snapshots. Reject expired cursors before emitting a batch.
- Open writers with `Tasks.open({file, author})`. It registers SQLite's
  `task_actor()` per connection. The creator `author` is immutable, and
  `actor` identifies each change. CLI precedence is --author, T_AUTHOR, USER.
- Mutation JSON matches show, using pre-delete snapshots for removals and
  an array for multiple IDs. Capture inside the transaction, print after commit.
- UUIDs survive edits and moves. Use the opaque `version` from a task's
  JSON with `--if-version` when acting on a previously observed task.

- Use `node:sqlite` Database with the DatabaseSync fallback for earlier
  Node 26 releases. Keep the shared namespace used by sibling project
  `ca`. The default file is `tasks/tasks.db` under `envPaths('@cto.af').data`.
- Scope is an absolute path, SQL NULL for global, or JS undefined for an
  all-lists query. Use `cwd IS ?`. SQLite allows duplicate NULLs under
  `UNIQUE(cwd, id)`, so retain the partial unique index for global IDs.
- Allocate the lowest unused integer from zero per scope. Accept base36
  strings case-insensitively and emit lowercase throughout the public API.
  Keep task IDs numeric only in storage and allocation. IDs convey neither age nor priority.
  `del`, `done`, `rm`, and `d` free IDs immediately. Removed text remains until
  pruned.
- `task_search` is an external-content FTS5 index keyed by SQLite rowid.
  Keep the insert, update and delete triggers in sync with schema changes.
  `find` accepts FTS5 expressions and preserves chronological order.
- Use `using tasks = await Tasks.open()` in CLI handlers. Scoped lists and
  watchers share the connection. `tasks.all` exposes read operations only.
  Keep SQL and transaction management out of the CLI. Raw write and insert
  helpers are internal to `#storage`.
- Keep allocation and insertion together inside `write()` (BEGIN IMMEDIATE).
  Moves and multi-ID deletes are atomic. Avoid holding a write lock while
  waiting for stdin or an editor. Preserve the edit conflict check.
