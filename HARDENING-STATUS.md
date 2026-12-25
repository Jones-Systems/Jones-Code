# Hardening sweep, group `jones-code-clients`: status at pause

Task `cloud-b9c2cc2e`. Paused on 25 December 2026 at about 08:01 UTC by order of M Jones.
Paused again a few minutes after it was resumed: see "Second pause". Work resumes only when M Jones says so.

**This branch is not ready for review and has no pull request.** It holds one finished fix that has
not been put up for review, plus unfinished notes, tests and trial patches.

## Second pause, 25 December 2026, about 08:37 UTC

Work resumed at about 08:32 UTC and was paused again five minutes later by order of M Jones. All sub-agents
were stopped in the middle of their work. This section is newer than the rest of the file and wins where they
differ. Nothing has been put up for review and no pull request is open.

**New since the first pause**

- **RT-8 is fixed and tested, but not reviewed by the lead** (`hardening-paused/ci/RT-8-fix.patch`). CI tried to
  disprove it and it stands, with a smaller fix than first proposed: after replaying a run that selected every suite,
  `main` keeps its own package tests. The new test failed before the fix; the three related suites then passed, 63 of 63.
  Lint, the boundary check and the test budget are not recorded for it. The earlier note that the nightly run limits
  this fault to a day was wrong.
- **The finished fix now sits on current `main`** (`hardening-paused/lead/server-test-reuse-on-main.patch`, made on
  `8f3a892bc`), with one more corrected sentence in the contributor guide. 109 tests and lint pass there. The strict
  boundary check, the wire test and the budget test had not been repeated on the new base. It merges cleanly with #2105
  as of `078aeef6d`.
- **WEB-1 is still undecided.** With the corrected test, today's code shows a woken thread 816 to 950 ms after the wake.
  The runs with the minute clock had not finished, so the possible 60 s delay is neither shown nor ruled out.
  Files: `runtime/WEB-1-experiment.patch`, `runtime/SnoozeWakeTmp.browser.test.tsx.txt`, `runtime/WEB-1-run.sh.txt`.
- **No verdict yet** on WEB-3 and WEB-4 (MOBILE had just set up the WEB-3 test) or on RT-6 (WEB had started a server test,
  `web/doubt-RT6-server.test.ts.txt`). No other finding was fixed.

**New rules from the overseer** (full text in `hardening-paused/restart-rules.md`)

- Leave every file alone that one of the other agents' open pull requests changes, and report the finding instead. Their
  pull requests are #2105 and those in it, #1949 #1958 #1978 #1969 #2074 #1989 #2011 #1993 #1980 #2051 #2057 #1986 #1950
  #1981 #2089 and #2101.
- Check each fault against the head of #2105 as well as `main`.
- Reuse of server test results (the finished fix) and Workstreams that stop updating (RT-1) are confirmed as ours.
- `main` fails the web test-file limit until #2107 merges. That is known.

**What this means for delivery**

| Pull request           | Can be fixed                                     | Report only, because their pull requests change the file |
| ---------------------- | ------------------------------------------------ | -------------------------------------------------------- |
| CI                     | The finished fix, RT-8, CI-5, CI-3               | CI-1, CI-2, CI-4                                         |
| Web                    | WEB-1, WEB-3, WEB-4, and WEB-5 if clear of #2054 | WEB-2                                                    |
| Shared client packages | RT-1, RT-2, RT-3, RT-6, RT-7                     | RT-4, RT-5                                               |
| Mobile                 | MOB-2, MOB-4 in `ThreadNavigationSidebar.tsx`    | MOB-1, MOB-3, MOB-4 in `HomeScreen.tsx`                  |

**What each sub-agent was told to do next**

- MOBILE: verdicts on WEB-3, WEB-4, RT-1 and WEB-5, then fix MOB-2 and MOB-4, then sweep mobile again.
- RUNTIME: verdicts on WEB-1, CI-5 and CI-3, then fix RT-2, RT-3, RT-7, RT-6 and RT-1, then sweep its packages again.
- WEB: verdicts on RT-6, MOB-3, RT-4 and RT-5, then fix WEB-3, WEB-4, WEB-1 and WEB-5, then sweep web again.
- CI: RT-8 is done. Next CI-5 and CI-3 after RUNTIME's verdicts, then `infra/task-cache` and the leads in `ci-1.md`.

## Where things stood at the first pause

- Sweep 1 of at most 5 is finished in all four areas, except for the CI parts listed under
  "Not covered". Sweep 2 has not started.
- Cross-checking had begun: a different sub-agent tries to disprove each important finding before it
  is fixed. Of the 22 findings below, 5 have such a verdict, and the lead checked 2 more by reading.
- One fix is committed here (`eb8a1230a`). Nothing else is fixed. No pull request is open, and
  nothing has been written on GitHub apart from this branch.
- No exploitable security problem was found, and nothing so far needs the owner's decision.
- Every agent ran at effort `xhigh`: the lead, WEB, RUNTIME, MOBILE and CI.

## What is in this branch

| Path                                             | Contents                                                                                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| commit `eb8a1230a`                               | The finished fix, 5 files.                                                                                     |
| `hardening-paused/findings/`                     | Full findings per area (`web-1`, `runtime-1`, `mobile-1`, `ci-1`) and the cross-check verdicts (`doubt-by-*`). |
| `hardening-paused/{web,runtime,mobile,ci,lead}/` | Tests that reproduce the findings, trial patches and measuring scripts.                                        |
| `hardening-paused/sub-agent-brief.md`            | The brief all four sub-agents work from.                                                                       |
| `hardening-paused/tools/`                        | Shell set-up: Node path, the two-slot runner for heavy commands, the open pull request lookup.                 |

Code files there end in `.txt` so that no test runner, linter or formatter picks them up. Remove the
suffix to use one. Files named `doubt-*` and `SnoozeWakeTmp` fail on purpose to print their results.
The findings mention scratch paths (`/tmp/claude-0/...`); the files that matter from there are copied
here. Raw CI logs and CPU profiles are not, because they can be fetched or recorded again.

**Before opening any pull request, start its branch from current `main` and take only the product
commits.** `HARDENING-STATUS.md` and `hardening-paused/` must never reach `main`.

## Fixed

**Server test results are reused when an unrelated export is added** (commit `eb8a1230a`, based on
main `0a027be91`).

- **Problem:** the result cache counted the whole `package.json` of a workspace package as a test
  input. Adding one export to `packages/contracts/package.json` discarded 897 of 1,026 reusable
  results. Also, one 503 from the cache made a whole shard run fresh (5 of 160 sampled shards).
- **Change:** only the export entries a test resolves count, plus every other field. A 5xx reply is
  repeated once after 5 to 10 seconds.
- **Evidence:** both new tests failed before the change and pass after it. With one export added, 129 of
  1,026 results were reusable before and all 1,026 after. Replayed over 16 real runs, average reuse
  goes from 268 to 397 of 1,026.
- **Checks passed:** inputs suite 37, manifest suite 47, hosted run 15, workflow and manifest 57,
  wire 5, lint, format, strict boundary check.
- **Cross-check by MOBILE:** stands. 400 random export edits against real Node and Vite gave no stale
  result, and a control with the protection removed did give some.
- **Not tested:** the live cache service, and the effect in real CI. The first pull requests after a merge
  still miss until `main` publishes a new manifest.

## Findings not fixed yet

Lines refer to main `72e71b51d`. "Stands" means a different agent tried to disprove it and failed.

### CI and build speed

| ID   | Severity    | Where                                                           | What goes wrong                                                                                                                                                                | Cross-check                 | Fix                                                                         |
| ---- | ----------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | --------------------------------------------------------------------------- |
| CI-1 | High        | `scripts/jones/ci/linux-changes.cjs`, `changedPaths`            | A pull request behind `main` also runs suites for files only `main` changed. 38 of 150 runs; 1,188 of 11,010 runner minutes.                                                   | Stands (MOBILE and RUNTIME) | Trial patch, `runtime/CI-1-trial-fix.patch`                                 |
| CI-5 | High        | `scripts/jones/ci/squashfs-node-modules.mjs:149-198`            | Adding an export to a workspace `package.json` discards the `node_modules` image. 28 of 209 runs missed it, 14 of them for exports only; about 15.5 extra runner minutes each. | Not started                 | Trial patch, `ci/image-key.patch`; 48 existing tests pass, new test missing |
| CI-2 | Medium      | `ci.yml`, `native_enrollment_qualification` and `release_smoke` | Three jobs still unpack the 2.1 GB package store. About 2.5 runner minutes per full run.                                                                                       | Not started                 | None. Native Enrollment belongs to another group                            |
| CI-3 | Medium-low  | `scripts/jones/check-boundary.ts`, `imports` and `owns`         | The boundary check wastes a third of its time: 20.5 s, or 13.5 s with the trial patch and identical output.                                                                    | Not started                 | Trial patch, `ci/check-boundary-speed.patch`; its tests have not been run   |
| CI-4 | Low         | `scripts/jones/ci/linux-changes.cjs`, `UNDECLARED_PATH_READS`   | A mobile-only change to the settlement restore action never runs the server test that loads it.                                                                                | Not started                 | None                                                                        |
| RT-8 | Low, latent | `scripts/jones/ci/main-tree-replay.cjs:22-32,101,390`           | A run marked `full` may have skipped package suites, and `main` then replays it without them. Not seen in 158 real runs.                                                       | Not started                 | None                                                                        |

Conditions for the CI-1 fix: diff `HEAD^1` against the merge `HEAD`, not against `HEAD^2`; keep today's
path as the fallback and the full run when the diff is empty; adjust the one test that asserts
`calls[2]`. `main` has since changed this file (#2056), so read it again first.

### Web

| ID    | Severity | Where                                                                             | What goes wrong                                                                                             | Cross-check | Fix                                                                                 |
| ----- | -------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| WEB-3 | High     | `apps/web/src/questionAttachments.ts:40-43`                                       | A typed answer to an agent's question is lost on reload or restart. Failing test: `web/WEB-3.test.ts`.      | Not started | Plan only: save it in the question's draft, in `answerDraftBridge.ts`               |
| WEB-4 | Medium   | `apps/web/src/jones/threadChecklist/checklistParts.tsx:186-192`                   | A checklist change cut off by a reconnect is shown as saved. Shown with the real panel, not a live session. | Not started | Plan only: treat an interrupted request as failed                                   |
| WEB-1 | Medium   | `apps/web/src/jones/threadStatusFilter/useThreadStatusFilter.ts:131`              | The sidebar redraws every second when idle: 313 ms per 6 s with 900 threads.                                | Not decided | `web/WEB-1.patch`. Possible flaw: a missed snooze wake could stay hidden up to 60 s |
| WEB-2 | Medium   | `apps/web/src/jones/workstreams/personalNotifications.tsx:136-141,168-170`        | Two notice buttons reload the whole app, and on desktop land on the home page.                              | Not started | Plan only: use the router                                                           |
| WEB-5 | Low      | `packages/client-runtime/src/jones/settlementNotifications/controller.ts:199-206` | The settled-thread inbox is saved again when nothing in it changed.                                         | Not started | Plan only. Consider waiting for #2054 and #1959                                     |

### Shared client packages (`packages/client-runtime/src`)

| ID   | Severity | Where                                                                                                                  | What goes wrong                                                                                                        | Cross-check                    | Fix                                              |
| ---- | -------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------ |
| RT-2 | High     | `connection/supervisor.ts:1839-1865`                                                                                   | After an outage, reopening the app does not reconnect until the retry delay ends, up to 5 minutes (210 s in the test). | Stands with changes (MOBILE)   | Use `mobile/RT-2-alt.diff`, not the one-line fix |
| RT-1 | Medium   | `jones/workstreams/personal/transport.ts:30-41`, `controller.ts:1675-1685`, `jones/sidebarProfiles/transport.ts:16-31` | One failed read stops Workstreams and sidebar profiles updating until reconnect.                                       | Not decided                    | Plan only. Must choose which errors to retry     |
| RT-4 | Medium   | `jones/remoteAdmission/controller.ts:1082`                                                                             | In Requests, records opened with "Load older records" disappear within 50 s.                                           | Not started                    | Tried and reverted, described in the findings    |
| RT-5 | Low      | same file, `:1082` and `:992-1005`                                                                                     | One failed read ends the linked-computer request feed; Refresh does not restart it.                                    | Not started                    | First half tried and reverted                    |
| RT-6 | Low      | `jones/worktreePublish/http.ts:152`                                                                                    | Publish requests have no time limit, so Approve and Deny can stay disabled.                                            | Not started                    | Plan only                                        |
| RT-7 | Low      | `state/session.ts:101,236-238`                                                                                         | The app stops asking for permissions after about 22 s of failures.                                                     | Stands, by reading only (lead) | Tried and reverted, described in the findings    |
| RT-3 | Low      | `rpc/session.ts:1092-1103`                                                                                             | The keep-alive check no longer corrects a wrong host clock.                                                            | Stands, by reading only (lead) | Plan only: record the reply as upstream does     |

RT-2: the one-line fix in `runtime-1.md` is wrong. If the attempt it starts fails, a new full delay
begins, and in one case the app reconnected after 295 s instead of 5 s.

### Mobile (`apps/mobile/src`)

| ID    | Severity | Where                                                                                          | What goes wrong                                                                                                                                     | Cross-check               | Fix                                                                  |
| ----- | -------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------- |
| MOB-1 | High     | `jones/mobileOrchestrator/DispatcherFailureRecovery.tsx`, about 334-350 and 543-562            | Finished Dispatcher requests are kept forever and make the phone download history back to the oldest one. An update costs 76 ms with 1,000 records. | Stands with changes (WEB) | Use `web/doubt-MOB1-variant.diff`, not `mobile/MOB-1-trial-fix.diff` |
| MOB-2 | Medium   | `jones/mobileOrchestrator/answerNotices.ts:310`                                                | Every streamed update parses every loaded answer again: 15 ms with 10 answers.                                                                      | Stands (WEB)              | `mobile/MOB-2-trial-fix.diff`, 0.02 ms                               |
| MOB-4 | Medium   | `features/home/HomeScreen.tsx:609-617`, `features/threads/ThreadNavigationSidebar.tsx:578-586` | With Workstreams on, "Move up" and "Move down" can do nothing or misplace the thread.                                                               | Stands with changes (WEB) | Plan only: wrap both in `useStableCallback`                          |
| MOB-3 | Low      | `jones/mobileOrchestrator/MobileOrchestratorScreen.tsx:239-243`                                | An answered question leaves its old Dispatcher listed as outstanding.                                                                               | Not decided               | Tried. It might hide a Dispatcher that is still working              |

MOB-1: the first trial fix would hide "Dispatcher routing blocked" and its recovery button when a later
run is refused. The variant keeps them, and all 87 existing tests pass with it. MOB-4 happens when a
neighbouring thread settles or leaves, or when the move is made on another device. It does not
happen after a move on the same phone.

All timings are from a shared cloud machine, not from a phone.

## What each sub-agent was doing when it stopped

| Agent   | Worktree and branch at `72e71b51d`                                                            | Last work                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| WEB     | `wt/web`, clean, no commits                                                                   | Cross-checking MOBILE. MOB-1, MOB-2 and MOB-4 decided. Next: MOB-3, RT-4, RT-5, RT-6.                           |
| RUNTIME | `wt/runtime`, one temporary test, copied here as `runtime/SnoozeWakeTmp.browser.test.tsx.txt` | Cross-checking WEB and CI. CI-1 decided. Next: rerun WEB-1 with a corrected fixture, then WEB-2 and CI-2.       |
| MOBILE  | `wt/mobile`, clean, no commits                                                                | Cross-checking the finished fix, RUNTIME, CI and WEB. The fix, CI-1 and RT-2 decided. Next: RT-1, WEB-3, WEB-4. |
| CI      | `wt/ci`, clean, no commits                                                                    | Still in sweep 1, scanning workflows and about to write the CI-1 fix.                                           |

The four sub-agent branches exist only on the paused machine and hold no commits, so they were not pushed.
Each findings file ends with that agent's own "State at pause" where it was in the middle of something.

## Next steps when work resumes

1. Finish the open cross-checks: WEB-3, WEB-4, RT-1 (MOBILE); MOB-3, RT-4, RT-5, RT-6 (WEB); WEB-1, WEB-2, CI-2
   (RUNTIME); CI-3, CI-4, CI-5, RT-8 (anyone but their finder).
2. Fix what survives, each with a test that fails first, from current `main`. Check the open pull
   requests again; the list used here is from about 07:27 UTC.
3. Open at most four pull requests: CI (the finished fix, CI-1, CI-5, perhaps CI-3, CI-4 and RT-8), web,
   shared client packages, mobile. RT-4 and RT-5 share a file with eight open pull requests (#1959, #1964,
   #1971, #1976, #1977, #1982, #2087, #2092); four of those were not read.
4. Sweep again over the areas below. Stop after two empty sweeps in a row, or five in all.
5. Watch CI on the pull requests, then send the final report.

## Not covered

- **CI:** all of `infra/task-cache`, incremental typecheck, pull request visuals scripts, dev runner, other cache
  keys, tests that match no files. Unproven leads are listed at the end of `ci-1.md`.
- **Web:** a long thread while it streams (the best lead), the install status, updates, history mirror,
  worktree publish, Requests, work queue, usage and Markdown panels.
- **Shared packages:** parts of the install plan and updates code, `designRequests/packetV1` and `route`,
  `voice-review.ts`, `nativeWriterFence`, `jonesActions`, and filter and length changes in contracts.
- **Mobile:** anything on a phone or simulator, `ThreadChecklistRow.tsx` after line 200, `apps/mobile-nitro` outside
  the Jones changes.
