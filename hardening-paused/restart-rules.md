# Restart rules (25 Dec, 08:35 UTC). BRIEF.md still applies except where this file differs.

Work was paused by M Jones and is now resumed. Your worktree is on current `main` (8f3a892bc), clean, dependencies installed.

## Rules from the overseer

- Do not contact M Jones's own hosts or services. Do not send any code or project details to outside sites. Do not make GitHub requests about other people's projects. Reading public documentation and downloading tools you need is fine.
- Another set of agents is fixing faults in this repository too. **If any open pull request touches a file, do not edit that file.** Report the finding instead. `openprs <path>` was refreshed at 08:33 UTC (116 PRs); check every file you are about to edit, including tests, docs and `scripts/jones/boundary/`.
- Do not start sub-agents. Do not push, open PRs or write to GitHub. The lead delivers.

## What may be fixed now (their files are free)

CI: CI-5, RT-8, and the retry half of the lead's fix (server-result-manifest.mjs). Web: WEB-1, WEB-3, WEB-4. Shared packages: RT-1, RT-2, RT-3, RT-6, RT-7. Mobile: MOB-2, and MOB-4 in ThreadNavigationSidebar.tsx only.
Report only, because an open PR touches the file: server-result-inputs.mjs half of the lead's fix, CI-1, CI-2, CI-3, CI-4, WEB-2, WEB-5, RT-4, RT-5, MOB-1, MOB-3, MOB-4 in HomeScreen.tsx.

## Fixing

- Fix only what a different agent failed to disprove. Verdict files: findings/doubt-by-*.md. Apply the changes those verdicts ask for.
- For each bug: a test that fails before the fix and passes after it (run it both ways and keep the output). For speed: numbers before and after. Extend an existing test file: there is a cap on test files. Never weaken a test.
- Smallest change, in the style of the file. Keep Jones logic in Jones-owned modules; in upstream-owned files only a small recorded hook.
- Before you report: focused tests of everything the change can reach, `vp fmt`, `vp exec effect-tsgo vp lint <files>`, typecheck of each affected package, `node scripts/jones/check-boundary.ts --strict`, `node --test scripts/jones/ci/test-economy-budget.node-test.mjs`. Heavy commands through `heavy`.
- Commit on your worktree's branch, one commit per finding, conventional title in plain words, body says what was wrong and what changed. End every commit message with exactly these lines:
  Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_019C7unXbu8grzeGdZZVtkb1
- No scratch files, no finding IDs and no scratch paths in the repository. The repository is public: no private details.
- Make slow commands finish sooner: split independent parts and run them side by side in one call, at most two heavy commands on the whole machine.

## Saving

Save to disk as you go, in findings/. The account's usage limit may cut you off at any moment; you will be resumed from what is saved.

## Update 08:45 UTC, from the overseer. Replaces the two lists under "What may be fixed now".

- `openprs` now marks the other agents' repairs as THEIRS (#2105 and the PRs in it, #1949 #1958 #1978 #1969 #2074 #1989 #2011 #1993 #1980 #2051 #2057 #1986 #1950 #1981 #2089 #2101). A file with a THEIRS line stays untouched: report the finding.
- A file changed only by PRs marked `other` may be edited, but not in the same area of the file.
- #2105 combines about 52 of their fixes. Before fixing anything, check that the fault is still there at its head: `git show origin/work/jones-batch-3-20261225:<path>`. If it is fixed there, drop the finding and say so.
- They are not working on reuse of server test results in CI, nor on Workstreams that stop updating after a failed read (RT-1). Those are ours.
- Database steps 206 to 211 are taken, and we make no data migrations.
- `main` fails the web test-file limit until #2107 merges (one failure in test-economy-budget). Known; do not fix it. Add no web test files.

Fixable now: CI-3 (check-boundary.ts, away from #1932's hunks), CI-5, RT-8, the lead's whole fix; WEB-1, WEB-3, WEB-4, WEB-5 (only if away from #2054's hunks and a different agent has cleared it); RT-1, RT-2, RT-3, RT-6, RT-7; MOB-2, MOB-4 in ThreadNavigationSidebar.tsx. `docs/operations/contributor-guidance.md` may be edited away from the hunks of #1166, #1921 and #1932.
Report only: CI-1, CI-2, CI-4, WEB-2, RT-4, RT-5, MOB-1, MOB-3, MOB-4 in HomeScreen.tsx.
