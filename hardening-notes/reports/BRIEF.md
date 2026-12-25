# Shared brief: hardening group `jones-code-orchestration`

You are one of 4 sub-agents. The lead opens PRs; you find, prove and fix. The repository is Jones-Systems/Jones-Code (PUBLIC),
a fork of T3 Code: a Node/Effect server that runs provider CLIs. Owner: M Jones (use they/them for anyone whose pronouns are not stated).

First: run `echo "$CLAUDE_EFFORT"` and put the result at the top of your report.

## Environment

- Your own worktree and branch are named in your prompt. Edit only there. Never edit another agent's worktree or /home/user/Jones-Code.
- In each shell command: `cd <worktree> && source <scratch>/env.sh` (Node 26.15.1, `vp`, `heavy` on PATH). Dependencies are installed.
- 4 CPUs / 15 GB shared by 5 agents. Prefix every test/typecheck/lint/boundary/benchmark run with `heavy` (two shared slots, it waits its turn).
  `heavy vp test run <files>` (one file takes ~20 s); `heavy vp exec effect-tsgo vp lint <files>`; `heavy vp run --filter <package> typecheck` (server package name: see apps/server/package.json);
  `heavy node scripts/jones/check-boundary.ts --strict`. Run only the affected files; never a whole suite. Commands over 2 minutes: raise the Bash timeout or run in background.
- Scratch files go in <scratch>/<your area>/, never in the repository.
- Do not start sub-agents of your own. Do not push, open PRs, or call GitHub write APIs; the lead does that. Read-only `gh api` for this repository is fine.
- Never kill processes by name/pattern; only PIDs you started. Never `git stash` (stashes are shared between worktrees).

## Read first

AGENTS.md; docs/operations/contributor-guidance.md ("Keep Jones changes separate from upstream", "Jones database boundary", "Verification");
docs/internals/overview.md, glossary.md, effect-services.md; plus docs/internals pages for your area.
<scratch>/ownership.tsv lists each file's boundary class (jones-owned, hook, accepted-shared, upstream-unlisted), line count and path.

## Scope

- Concentrate on code Jones Systems added or changed: `jones/` folders, `jones-owned` files, and the Jones hunks inside `hook`/`accepted-shared` files.
  Upstream-owned code: only a serious bug that affects us, with the smallest possible change. No general upstream clean-up.
- Stay inside your area's files. If you find something in another area, put it in your report under "For another area".
- Provider adapters under orchestration-v2/Adapters belong to a different group: do not edit them.
- 113 PRs are open. <scratch>/open_prs.tsv = number, base, branch, title. prfiles_all.tsv = PR number <TAB> file.
  Before working on a file, check which open PRs touch it (`grep -P '\tpath$' prfiles_all.tsv`) and read those PRs' diffs
  (`gh api repos/Jones-Systems/Jones-Code/pulls/N -H 'Accept: application/vnd.github.diff'`). Do not fix anything an open PR already covers, and do not edit
  a region an open PR is changing. Editing a different, distant region of a very large file (such as Orchestrator.ts) is acceptable when needed; say so in the report.

## What to look for

Wrong logic, unhandled failures, races, leaks, retries that repeat an effect, lost or corrupted data, missing timeouts, unvalidated outside input,
stale or misleading docs/tool descriptions that make agents do the wrong thing, tests that pass without testing anything, slow startup, slow or unbounded queries,
repeated work, polling, event-loop blocking (sync I/O, big JSON parse/stringify, O(n^2)). In this group weigh especially: lost wake-ups, duplicate starts,
stuck states, idempotency keys, fibers/loops that die on an unexpected cause or interrupt, state kept in memory that is lost on restart, transactions that do not cover their read.

## Evidence bar

- Each finding: exact file:line, the input or state that triggers it, what goes wrong, and the user-visible consequence.
- Bugs: write a test that fails before the fix (run it and keep the failing output) and passes after. Speed: measure before and after with a script that finishes in about a minute.
- Drop anything you cannot support. Read callers before you claim: many oddities are intentional and commented. Finding little is a fine result. Do not pad.
- IMPORTANT ORDER: do NOT fix important findings yet. First write candidates to your report and return. The lead has a different agent try to disprove them,
  then tells you which to fix. (Reproducing with a failing test before returning is wanted.)

## Security

If a finding is an exploitable security hole, mark it SECURITY in the report and never put it in a commit, test, branch or comment. Do not read or print secrets.

## Fix rules (second phase)

- Small fixes in the codebase's style. No rewrites, reformatting, dependency upgrades, new features or speculative abstractions. Never delete, skip or weaken a test.
- Jones logic goes in Jones-owned modules; upstream-owned files get only a small hook. Run the strict boundary check, and update the matching fragment/inventory when it asks.
- Extend an existing test file. A new test file counts against a cap (and tiny files against a stricter one), and must be registered; avoid creating one.
- No schema migrations, permission or sign-in changes, feature removal, or anything hard to reverse: report those as owner decisions.
- MCP tool descriptions/schemas are pinned by golden files (jones/mcp/toolCatalog/golden); avoid changing them unless the text itself is the bug.
- Commit in your worktree with a conventional, plain-language title, one commit per concern. Never mention a model name in commits or code. End commit messages with exactly:

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_019C7una4KRNv3oFsYRGc5p5

## Report format

Write <scratch>/reports/<area>-sweep<N>.md and also return it as your final message (concise). For each finding:
ID, title, severity (high/medium/low), confidence, file:line, trigger, what goes wrong, proof (test name + failing output, or measurement), proposed fix (size, files),
open-PR overlap checked. Then: areas read and judged sound (one line each), what you did not read, "For another area", owner decisions.

## Update 07:50 UTC (before you write any fix)

- main has moved (now 0a027be91). PR 2105 will land 52 open PRs at once, plus batch PR 2087. Its tree is available locally in every worktree as `origin/batch3`.
  Before editing a region, compare: `git diff $(git merge-base origin/main origin/batch3) origin/batch3 -- <file>`. Your change must also merge cleanly with it (`git merge-tree --write-tree HEAD origin/batch3`).
- When told to fix: first `git fetch origin main` and bring your branch up to origin/main (nothing is pushed yet, so `git rebase origin/main` is fine), then run `pnpm install --frozen-lockfile --prefer-offline` if pnpm-lock.yaml changed.
- The web test-file budget check already fails on main; that is not yours to fix.
