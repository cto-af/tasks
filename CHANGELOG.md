# Changelog

## Unreleased

## 0.0.4 - 2027-01-02

### Changed

- Install the VS Code extension during `t install` when the `code` CLI is available. Use `--no-vscode` to skip it.

## 0.0.3 - 2027-01-02

### Added

- Add `-f, --file <filename>` to `t add` and `t a` to append a project-relative Markdown source link to each task, including in batches. Use `--line <number>` to target a line other than the first ([`d002240`](https://github.com/cto-af/tasks/commit/d0022400f209b571588be09774d3ad3e76235c14))
- Add Bash, Fish and Zsh completions for `--file` and `--line` ([`d002240`](https://github.com/cto-af/tasks/commit/d0022400f209b571588be09774d3ad3e76235c14))
