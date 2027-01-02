# Changelog

## Unreleased

## 0.0.4 - 2027-01-02

- Update to @cto.af/tasks@v0.0.4

## 0.0.3 - 2027-01-02

### Added

- Include the task version in assistant drafts so the tasks skill can detect edits and reused IDs before starting work.
- Show a live task list for each workspace folder and an unread count in the Activity Bar. Collapsed folders keep their unread counts ([`767d40f`](https://github.com/cto-af/tasks/commit/767d40f6e4554b9d58ae458546769b84c2b91b32), [`69a68cf`](https://github.com/cto-af/tasks/commit/69a68cf4a87a9db452050f2f35fe58a4aa09c12a))
- Add, edit and complete multiline tasks from the sidebar. Use the global **Add Task** shortcut from anywhere in VS Code ([`767d40f`](https://github.com/cto-af/tasks/commit/767d40f6e4554b9d58ae458546769b84c2b91b32), [`a035655`](https://github.com/cto-af/tasks/commit/a03565586f74549ab58fa837f8116b3c63f51166))
- Undo and redo additions, edits and completions from the sidebar toolbar. Undo history covers the last 100 changes in the window ([`b7a5568`](https://github.com/cto-af/tasks/commit/b7a5568583be1f3736afe5a07e05bc6d068b7f0b), [`4ce96d2`](https://github.com/cto-af/tasks/commit/4ce96d25cf1c35bcaf2abfd74487a753b281de66))
- Search across workspace folders with FTS5 and reveal the selected task in the sidebar ([`1eb6891`](https://github.com/cto-af/tasks/commit/1eb6891d6f7fad8f1a958cb59737e1f7bf7348d2))
- Wrap task previews to fit the sidebar and highlight task IDs. Set `ctoAfTasks.previewLines` to change the three-line default ([`989b239`](https://github.com/cto-af/tasks/commit/989b239da46fae22227585b164b130b2ad294930), [`e1a71c4`](https://github.com/cto-af/tasks/commit/e1a71c41a44603d2f667c356f6ec78272d214e5d))
- Highlight new tasks for five seconds by default. Set `ctoAfTasks.highlightDuration` in milliseconds or use `0` to hide the dot ([`d5e0f4e`](https://github.com/cto-af/tasks/commit/d5e0f4edaf96341b287e2758ea4396cf8f1a1774), [`b1fbc59`](https://github.com/cto-af/tasks/commit/b1fbc591c618ce1e76bc9d43c85b0dc8e7d2e3bf))
- Show the full task, author and creation time on hover after the delay set by `workbench.hover.delay`. Source links appear in the tooltip and stay out of the preview ([`c496394`](https://github.com/cto-af/tasks/commit/c49639493e0c3a9e5ac0b53b0180ace9472f8eb9), [`a1a0813`](https://github.com/cto-af/tasks/commit/a1a0813e3adb686cb552468b7a08eeee1e292e03), [`4d6f496`](https://github.com/cto-af/tasks/commit/4d6f4961682cd6ab7202302fcf0ae84bc58a229c))
- Edit tasks in Markdown and press **Escape** to close the editor. Set `ctoAfTasks.closeOnSave` to `false` to keep editors open after a manual save ([`798cfa8`](https://github.com/cto-af/tasks/commit/798cfa8b851bc4555576552f1b0e3a7638744f79), [`fbb85c4`](https://github.com/cto-af/tasks/commit/fbb85c4e63574d7af2e7554f71de934cd55943ff), [`8c364eb`](https://github.com/cto-af/tasks/commit/8c364ebd89724181491f165a2b48004525bfcbe4))
- Create tasks from selected text or use **Add Task Here** to link a draft to the cursor line. **Open Source Location** returns to the original lines ([`efb50c8`](https://github.com/cto-af/tasks/commit/efb50c820ae45188cbc37a88e7ae1418090b3d1a), [`a81d124`](https://github.com/cto-af/tasks/commit/a81d1248a06d58c04be04fd2f172e5ec61076b62), [`546ca08`](https://github.com/cto-af/tasks/commit/546ca08c38006051d4b8d4438b07de39562b621d))
- Prepare prompts for Codex, Claude Code or GitHub Copilot. Remember the preferred assistant per folder in `ctoAfTasks.assistant` and offer **Copy Prompt** when none is running ([`524f971`](https://github.com/cto-af/tasks/commit/524f971fc82ed27f86117386b2e8d106114525f7), [`6e8c1c7`](https://github.com/cto-af/tasks/commit/6e8c1c739c397dabd30d679fda2252e73702072d))
- Convert tasks to GitHub issues with the GitHub CLI. The first line becomes the title and the remaining text and source link form the body. Set `ctoAfTasks.ghPath` to locate the executable ([`cc48de3`](https://github.com/cto-af/tasks/commit/cc48de3d745081fd3553fe1c98b8f379c73dec75), [`7454226`](https://github.com/cto-af/tasks/commit/7454226f0c97a5d55670acece216d665a6a58b25))
- Choose the GitHub remote per folder with `ctoAfTasks.issueRemote`. By default, prefer `upstream`, then `origin`, then the first other GitHub remote ([`bbee52c`](https://github.com/cto-af/tasks/commit/bbee52cd9bd987e55aeecbf9178459222fcafdb0))

### Fixed

- Keep drafts available when changing language mode or closing one of several split tabs ([`5b6b5de`](https://github.com/cto-af/tasks/commit/5b6b5de92e1c5516ecb7e8e27e76ac59345882d6))
- Reject blank descriptions above source links without losing the draft. Show **Review source** for existing link-only tasks ([`7809205`](https://github.com/cto-af/tasks/commit/78092052ad1287540151ae82f9eccbc51831e147))
