# Hardening sweep, group `jones-code-clients`, task cloud-48705f1e

Running notes. This branch never gets a pull request. Continues the saved work on
`cloud/harden-20261225-jones-code-clients-server-test-reuse`; finding IDs are the ones used there.
Base: main `044fed1bf`. Effort `xhigh` for the lead and both sub-agents.

`hardening-notes/`: verdicts (`doubt-by-*.md`), notes per sub-agent (`a.md`, `b.md`) and their commits as patches.

## Delivered

- #2113 server test results are reused when an unrelated export is added. Proof repeated on current main:
  both new tests fail on main's code; inputs 37, manifest 47, hosted/workflow/cache 38, wire 5, budget 10 pass;
  strict boundary, lint and format pass; merges cleanly with #2105, #2023, #2087.

- #2114 three CI fixes on branch `-ci-coverage-and-speed`:
  - RT-8, reviewed by the lead, stands. Test fails on main (21 of 22), passes with the fix.
  - CI-5, second check by B stands. New test fails on main (48 of 49), passes with the fix. A manifest that is not
    JSON keeps its blob id, so a broken fixture cannot disable the image.
  - CI-3, second check by B stands. 22.0 s to 13.0 s, `--strict --json` output identical (551,506 bytes). It shares
    two files with #1932 in other hunks and adds no conflict; the brief names CI-3 for delivery, so it is included.

- #2119 shared client fixes on branch `-shared-clients`, five commits by A, all diffs read by the lead:
  - RT-2 opening the app retries a long outage at once (2 failed, 43 passed before; 45 passed after).
  - RT-7 permission checks go on after four failures. RT-3 every connection check records the server time.
  - RT-1 ended Workstreams and profiles subscriptions are opened again (9 failed before; 68 passed after).
    Second check by B: stands.
  - RT-6 time limits on publish reads only (4 failed, 14 passed before; 18 passed after). B's check: stands with
    that change; decide, policy update and reclaim keep no limit, because the server loses track of a started push.
  - Whole client-runtime suite 3476 passed. No open pull request changes any of the 16 files.

- #2123 web and mobile fixes on branch `-web`, head `68b531d738`, six commits (five by B, one by the lead), all diffs
  read by the lead: WEB-1 idle sidebar, WEB-3 typed answers, WEB-4 checklist, MOB-2 Dispatcher answers, MOB-4 sidebar
  moves, and WEB-7 (new): `worktreePublish/WorktreePublishSettings.tsx` re-read the policy after a failed save and that
  read cleared the error. WEB-7 test: 1 failed / 14 passed before, 15 passed after. No open pull request, #2105
  included, changes any of the 17 files. This was the last of the four allowed pull requests.

- SH-1 (found by A, B's second check: stands, impact smaller than first written) added to #2119 as commit `186313bc6d`:
  update checks re-read every older build while the next one is unfinished, 112 requests per repeated check before, 4
  after (first check 221 and 113). True only for an up-to-date host that is not an enrolled follower, about 7% of the
  time in the Linux list. Test 1 failed / 227 passed before, 228 passed after; fuzz of 34,434 checks without a
  difference when list and run page agree. Verdict in `hardening-notes/doubt-by-b.md`.

## Report only (file taken, another group's part, or not worth a change now)

- High: CI-1 `scripts/jones/ci/linux-changes.cjs` `changedPaths` (#1993 changes the file). MOB-1
  `DispatcherFailureRecovery.tsx` (#1943, #2087).
- Medium: `apps/server/src/jones/worktreePublish/http.ts`, a decision interrupted when the page closes mid-push
  (server part, not ours). CI-2 `ci.yml`. RT-4 `jones/remoteAdmission/controller.ts:1082`. WEB-2
  `personalNotifications.tsx:136-141,168-170`. MOB-4 in `HomeScreen.tsx:609-617` (#2027).
- Low: CI-4, RT-5, WEB-5 (#2054), MOB-3 (#1993).
- Low, new, WEB-6: `apps/web/src/jones/linkedThreads/JonesLinkedRelationshipsPanel.tsx:281,318` reads the live thread
  (`useThreadProjection`), upstream's panel reads the quiet one (`useQuietThreadProjection`). The panel redraws for every
  streamed event: 60 of 60, 0.5 to 1.3 ms each while collapsed, 1.7 to 5 ms open (5 to 100 agents, 100 to 900
  threads, Chromium). Fix: use the quiet hook in both lines. #1993 changes the file.
- Long thread while streaming: the chat view and the row builder hold still or patch one row. Of the Jones parts that
  follow the live thread, only WEB-6 redraws in normal use. The thread monitor does while its window is open (its
  `detail.ts` is taken by eight open pull requests). Nothing else found.

## Update 09:55 UTC

- #2113 and #2114 are merged. #2119 and #2123 still merge cleanly with `main`.
- GitHub's file lists overstate stacked pull requests. Checked with a trial merge instead: nobody changes the files of
  MOB-1, WEB-2 and WEB-6 any more, so they are being fixed and go to #2123 in ONE more push.
- Local branch, not pushed yet (patches below hold the same commits): WEB-2 (notice buttons reload the app), WEB-6 (linked
  threads panel redraws), and from the last sweep: accepted update requests shown as errors, an unconfirmed decision that
  never cleared, the next checklist item wiped while one is added. 120 tests in 7 files and the web typecheck pass.
- Agent B is finished (sweep done, nothing more to fix; not read: most markup of `InstallStatusPanel.tsx` 1300-2895).
- Combined local branch: format, lint, strict boundary and test caps pass too.
- MOB-1 is done (agent A, reviewed by the lead): the reviewed variant hid a storage error and did not save a later refusal,
  both corrected and tested. Per streamed update with 300 / 1,000 kept records: 24 / 87 ms before, about 3 / 8 to 11 ms after.
- The six new commits are saved on `cloud/harden-20261225-jace-jones-code-clients-web-next` (no pull request).
- All other checks pass on that branch: 209 web and 277 mobile tests, web typecheck, lint, format, boundary, test caps.
- New, report only: R-2 `packages/client-runtime/src/jones/remoteAdmission/controller.ts:867` (`denyOlderThan` says nothing
  when a page read fails, #2092). K-2 `apps/mobile/src/jones/threadChecklist/ThreadChecklistRow.tsx:133` (next item wiped
  on the phone) and K-3, same file (a checklist deleted elsewhere leaves its sheet open and Add goes to the first
  checklist): #2014 and #2105 change the file.
- Blockers now: CI-1 and CI-4 #2117, CI-2 #1921, RT-4 and RT-5 #2092, WEB-5 #2054, MOB-3 #2103 and #2106, rest of MOB-4
  #2027 and #2105.

## Update 10:15 UTC

- #2105, #2014, #2027 and #2117 were merged too. Open pull requests fell from 112 to 61. `web-next` now holds `main`
  `7c48cd1baa` (`363580b349`).
- Free now: `linux-changes.cjs` (CI-1, CI-4), `ThreadChecklistRow.tsx` (K-2, K-3), `HomeScreen.tsx` (rest of MOB-4).
  Agent B fixes K-2, K-3 and the home screen on top of `web-next`, for the same last push to #2123. Agent A does CI-1
  on its own branch `-ci-changed-paths`. All four pull request slots are used, so CI-1 gets NO pull request; it goes in
  the report for the overseer.
- Still taken: CI-2 #1921, RT-4, RT-5 and R-2 #2092, WEB-5 #2054, MOB-3 #2103 and #2106.

## Update 10:14 UTC

- #2123 was merged at 10:10 with its first SIX fixes only (WEB-1, WEB-3, WEB-4, WEB-7, MOB-2, sidebar part of MOB-4).
  The other six are NOT in `main`: MOB-1, WEB-2, WEB-6, update requests shown as errors, unconfirmed decision, next
  checklist item. They are on `web-next` (`fcd186709b`, holds `main` `e8a600c759`), all checks pass, mobile typecheck too.
- All four pull requests have been opened (#2113, #2114, #2123 merged; #2119 open), so these and CI-1 stay on branches
  without a pull request until the overseer decides.

## Update 13:05 UTC (newest)

- All four pull requests are merged: #2113, #2114, #2119, #2123. The usage limit stopped agent A at about 10:35; work went
  on after 12:50.
- #2126 (extra task from the overseer, outside the four), MERGED 13:08 UTC: `migrationTemplateStore.test.ts` no longer fails at random and
  now catches a store that writes in place. Old test: normal 5/5 passed, writers a second late failed, in-place store
  5/5 passed (missed). New test: 8/8, 5/5 passed, in-place store failed 10/10. Test only.
- `cloud/harden-20261225-jace-jones-code-clients-app-fixes` (`ab4fcbbfbd`, from `main` `daeec51de1`, NO pull request)
  replaces `-web-next`: its six fixes, plus K-2 and K-3 (phone checklist sheet) and the home screen part of MOB-4, plus
  shorter versions of our own tests so the test caps hold. Merges cleanly with `main` `37517e1898`; caps there: web 1.631
  of 1.64, mobile 1.810 of 1.81. Without the fixes 3 of 35 mobile and 6 of 134 web tests fail, with them all pass.
  350 tests of the touched mobile folders pass. Web and mobile typecheck, lint, format, strict boundary, caps: 0.
- `main` failed the web test cap at `cde78e52d8` (1.641 of 1.64). It holds again since #2119, #2103 and #2092.
- Still taken: CI-2 `ci.yml` #1921, WEB-5 #2054, nativeWriterFence #2074.
- `-ci-changed-paths` (`207ee7c917`, pushed, NO pull request), read by the lead, merges cleanly with `37517e1898`, all 574
  CI contract tests pass on that merge:
  - CI-1 `cf66c5fb99` chooses jobs from the merge CI tests. CORRECTION: saves about 3% of runner minutes (261 of 9,037 in
    87 runs), not 11%. Finished runs alone 4.3%. Also closes a gap: a change that `main` had taken back was left out and
    its suite did not run. In doubt it uses the old list. 0 of 87 runs got a list that misses a file.
  - CI-4 `207ee7c917` runs the server tests for three web and mobile files they load.
  - Left, low: `apps/server/src/jones/upstreamPointers.test.ts:13` scans all of `apps/desktop/src`; a desktop-only pull
    request can break it unseen.
- `-requests-page` (`6264ae08ea`, pushed, NO pull request), read by the lead, merges cleanly with `37517e1898` alone and
  together with `-app-fixes`, caps hold in both cases:
  - R-2 `041d44349e` "Clear older" says when it could not check everything (3 failed / 14 passed, then 17).
  - RT-4 `9e319ef9c6` opened older pages are read again on refresh (1 / 17, then 18). The saved proposal (skip the read) was
    unsafe: evaluator settings and recovery evidence change without a new feed revision.
  - RT-5 `6264ae08ea` a failed read no longer ends the feed (3 / 18, then 21). The saved proposal (swallow the error) was
    unsafe: an old list looked current.
  - Two new visible sentences show in English until `i18n:generate` runs; six open pull requests change the catalogs.
- Last sweep, A, finished: all 119 source files of `packages/contracts/src/jones` read in full, no proved fault. One low
  lead, not proved: a machine name over 64 characters would make an install plan refuse (`installPlan.ts` label limit,
  `apps/web/src/jones/installStatus/entrypoints.ts` `selectionFor` sends it uncut).
- Last sweep, B, finished: `InstallStatusPanel.tsx` 300-3615 and all of `scripts/jones/pr-visuals`.
  - Done, added to `-ci-changed-paths` as `8f2e548add`: the screenshot job deleted two installed copies just before its
    runner is thrown away. 15.8 s before, 1.7 s after with real installs and a stand-in browser step, one run each.
  - Report only, #2041 changes the panel. Medium: `refreshAll` (line 1152) overwrites the message of a computer that failed.
    Low: Include, All and None (1995, 2016, 2129) stay enabled while "Done" saves, and a change made then is lost.
    Proof `panel-proof-tests.patch`, tried fix for the second `edit-while-saving.trial.patch`, both below.
  - Report only, low: `export-tree.mjs:61-66` and `runner-tier2.mjs:94-99`, the time limit does not end a hung local capture;
    Ctrl-C leaves the copies (661 MB or more) in the temp folder.

## FINAL STATE, 25 Dec

- Merged: #2113, #2114, #2119, #2123, #2126. Waiting for the overseer, no pull request: `-app-fixes` (`ab4fcbbfbd`),
  `-requests-page` (`6264ae08ea`), `-ci-changed-paths` (`8f2e548add`). All three merge together into `main` `2b402e1565`:
  no conflict, caps hold (mobile exactly at 1.81), strict boundary, web and mobile typecheck pass.
- Both sub-agents are finished and nothing is running. `-web-next` is replaced by `-app-fixes`.
- MOB-3 decided by the lead: STANDS, low. An ordinary request leaves the list "Other dispatcher requests and drafts" once
  the Dispatcher accepted it, so the list was never the way back to a working Dispatcher; an accepted answer stays there
  for good and cannot be dismissed. One-line fix in `MobileOrchestratorScreen.tsx:232`, saved as
  `MOB-3-one-line.diff` below. Repro fails on `daeec51de1`; with the line all 97 tests of the file pass. Report only:
  the only test file that mounts the screen, `OrchestratorComposer.test.tsx`, is changed by #2070, and the mobile test
  cap has about 4 lines left.

## In progress (older list)

- B: one bounded sweep of web installer/update status, Requests pages, work queue, mobile checklist row, mobile-nitro.
- Lead: watches CI of #2113, #2114, #2119 and #2123.
- Read with nothing more worth fixing. Lead: web usage, fleetUpdates, historyMirror settings and state, worktreePublish
  settings and api, storageCleanupResults; `scripts/jones/tsrs` (typecheck wrapper, locks, build info, config inputs),
  incremental typecheck, `publish-ui-variation.ts`; the free unread files of `packages/shared/src/jones`. A:
  client-runtime installPlan, updates, designRequests, voice-review and 15 Jones contract files in full.
- Not read: `scripts/jones/pr-visuals`, about 45 Jones contract files (35 of them read in part).
