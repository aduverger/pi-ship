# @aduverger/pi-ship

One-command shipping workflow for the [Pi coding agent](https://pi.dev).

Run `/ship` on a repository or multi-repo workspace to **rebase your branch, simplify changes, curate tests, run an independent code review, open draft GitHub PRs, and watch CI & PR comments until everything is green**. It runs autonomously by default (pausing only when something is ambiguous, or on every review if you pass `--interactive`).

![ship-it](https://media1.tenor.com/m/YEIeLVDQpxsAAAAC/shipping-ship.gif)

## What `/ship` does

1. **Preflight & rebase** — Checks that every repo is clean, fetches `origin`, fast-forwards default-branch context repos, and rebases changed feature branches.
2. **Simplify** — Cleans up changed code and removes unnecessary complexity without changing behavior.
3. **Curate tests** — Prunes redundant or brittle branch tests, fills meaningful coverage gaps, and runs validation.
4. **Independent review** — Spawns a fresh read-only Pi reviewer over the full workspace diff, evaluates findings (`fix` / `accept` / `defer`), and applies approved fixes across review rounds.
5. **Push & open draft PRs** — Pushes reviewed commits (`--force-with-lease`) and creates or updates draft GitHub PRs.
6. **Watch CI & PR comments** — Polls PR checks and new PR comments after pushing, investigates and fixes failing CI, triages PR comments with the same review-decision criteria, pushes follow-up fixes (up to 3 cycles), and re-triggers comment-based automated reviewers when needed.

## Requirements

- Pi 1.9 or newer
- Git
- GitHub CLI (`gh`), authenticated for `github.com`
- Clean, committed feature branches (and no local-only commits on default-branch context repos)

## Install

From npm:

```sh
pi install npm:@aduverger/pi-ship
```

From a local checkout:

```sh
git clone https://github.com/aduverger/pi-ship.git
cd pi-ship
npm install && npm run build
pi install .
```

For a one-off development run:

```sh
pi -e ./dist/index.js
```

## Usage

Inside a Git repository, `/ship` targets that repository. From a parent workspace directory, it discovers direct child Git repositories (or only the ones you name):

```text
/ship                        # auto mode + post-PR watch (default)
/ship --interactive          # pause for your decision on review findings & PR comments
/ship --no-watch             # stop after creating/updating PRs without watching CI/comments
/ship api frontend           # target specific child repos in a workspace
/ship --reviewer openai-codex/gpt-6.2-sol  # review with a different provider/model than the session
```

Operational commands:

```text
/ship status                 # inspect current stage, repos, and review/watch progress
/ship resume                 # resume an interrupted run
/ship abort                  # abort active rebases and end the run
```

**Mode & limits:**
- **Auto mode (default)** applies evidence-based dispositions automatically without pausing (up to 5 independent review rounds and 3 post-PR watch cycles). Any remaining findings at the review cap are disclosed as PR follow-ups, and ready PRs with remaining blocking findings are returned to draft.
- **`--interactive`** pauses after independent review rounds and new PR comments to present findings and wait for your decisions before editing code.
- **`--reviewer provider/model`** overrides the reviewer model (default: the current session model). It is validated before any repository is touched, kept for every review round and `/ship resume`, and shown in `/ship status`. Thinking stays at `high`.
- **Claude providers**: When using `claude-bridge` or `claude-code`, the reviewer automatically loads your installed `pi-claude-bridge` (`pi install npm:pi-claude-bridge`) or `pi-claude-code` (`pi install git:github.com/earendil-works/pi-claude-code`) package.

## Safety properties

- **Clean-tree guard** — Refuses to start with uncommitted changes; default-branch context repos stay immutable.
- **Read-only reviewer** — Reviewer subprocess has no bash, edit, write, or MCP tools.
- **Reviewed-SHA & drift checks** — Re-checks base branches before publishing (restarting from rebase if a default branch moved) and verifies pushed commits match the reviewed SHA.
- **Safe pushes & resumability** — Existing remote branches use `--force-with-lease`; interrupted runs can continue with `/ship resume`.
- **No unsolicited PR replies** — PR comments are evaluated locally without auto-replying or resolving threads on GitHub (only optional comment-based re-triggers for automated reviewers after a fix push).

## Development

```sh
make check
make pack-check
```

Release a version from a clean `main` branch:

```sh
make release VERSION=0.1.13
make release VERSION=0.2.0-rc.1 NPM_TAG=next
```

The changed-line simplification prompt is adapted from [MattDevy/pi-simplify](https://github.com/MattDevy/pi-extensions/tree/main/packages/pi-simplify). See [NOTICE.md](NOTICE.md).
