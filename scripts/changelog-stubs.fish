#!/usr/bin/env fish
# Run after a release. Requires Git, Fish and an authenticated GitHub CLI.
function changelog_error
    echo $argv >&2
    exit 1
end

cd (status dirname)/..
or exit 1
set -l repo cto-af/tasks
set -l remote (git remote get-url origin)
string match -qr '^(https://github\.com/|git@github\.com:)cto-af/tasks(\.git)?$' -- "$remote"
or changelog_error "Expected origin to be $repo."

set -l changes (git status --porcelain --untracked-files=all)
or exit 1
for change in $changes
    test "$change" = '?? scripts/changelog-stubs.fish'
    or changelog_error 'Commit or stash pending changes first.'
end

git fetch origin main
or exit 1
set -l base (git rev-parse FETCH_HEAD)
or exit 1
set -l original (git branch --show-current)
or exit 1
test -n "$original"; and test (git rev-parse HEAD) = "$base"
or changelog_error 'Start on a clean branch at the current origin/main commit.'

set -l files
for file in CHANGELOG.md vscode/CHANGELOG.md
    set -l lines (cat "$file")
    or exit 1
    if contains -- '## Unreleased' $lines
        continue
    end
    test "$lines[1]" = '# Changelog'; and test -z "$lines[2]"; and string match -q '## *' -- "$lines[3]"
    or changelog_error "Unexpected heading in $file."
    set -a files "$file"
end
if not set -q files[1]
    echo 'Both changelogs already have an Unreleased section.'
    exit 0
end

gh auth status --hostname github.com
or exit 1
set -l branch changelog-stubs-(git rev-parse --short HEAD)
set -l title 'docs: start unreleased changelog sections'
git switch -c "$branch"
or exit 1
for file in $files
    set -l lines (cat "$file")
    or exit 1
    printf '%s\n' '# Changelog' '' '## Unreleased' '' $lines[3..] > "$file"
    or exit 1
end
git add -- $files
and git diff --cached --check
and git commit -m "$title [skip ci]" -- $files
or exit 1
set -l head (git rev-parse HEAD)
or exit 1
git push -u origin "$branch"
and git switch "$original"
or exit 1

set -l pr (gh pr create --repo "$repo" --base main --head "$branch" --title "$title" \
    --body 'Prepare the changelogs for the next release without changing published entries.')
or exit 1
echo "$pr"

# Skip the push workflow on main as well as the pull request workflow.
gh pr merge "$pr" --repo "$repo" --merge --match-head-commit "$head" \
    --subject "$title [skip ci]"
or exit 1
