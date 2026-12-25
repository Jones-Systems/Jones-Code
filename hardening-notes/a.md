xhigh
(sub-agent A, shared client packages; worktree /home/user/wt/a. Typecheck needs `node scripts/jones/tsrs/patch.ts` once per worktree, because the install skipped scripts.)

## RT-2: FIXED, commit "fix(client-runtime): opening the app retries a long outage at once"

- Files: `packages/client-runtime/src/connection/supervisor.ts` (already a recorded hook), test in `src/jones/connection/betterRouteRecovery.test.ts`, one sentence corrected in `docs/internals/connection-runtime.md`. No open PR changes any of them; #2105 does not touch them.
- Change: a wake ends a retry wait longer than 30 s. The time of the retry that an early attempt replaced is remembered (monotonic clock); while it is still ahead, a failed attempt neither climbs the ladder nor moves it. Applies to network changes too, which had the same push-back on main.
- Differs from the saved RT-2-alt.diff: that one still climbed the ladder on every wake, so after two wakes during a 64 s delay the next pause was 300 s instead of 128 s. Fixed here, test covers it. No flag needed.
- Before (main): 2 failed / 43 passed ("attempt" stays 6, expected 7). One-line fix: 2 failed (retryAt 198000 instead of 126000). Saved trial: 2 failed (retryAt 426000 instead of 254000). After: 45 passed. Output: scratch a/rt2-*.txt.
- Case table repeated with the final code: server back 5 s after the wake with 10 / 60 s left: 5 / 55 s (same as no wake, main 5 / 55, one-line fix 295 / 295). 360 wakes in an hour on a dead server: 348 attempts, at most about one per wake.
- Checks: 427 tests in src/connection, src/jones/connection, src/rpc, src/jones/shellSync, stories, routing benchmark, threads-sync; format, lint, client-runtime typecheck, strict boundary (exit 0), test budget OK.
- Not covered: no device or browser. If the network needs longer than the first attempt after a wake and sends no network event (tailnet or VPN), the old wait still applies (208 s in the test), until the next wake or the planned retry.

## WEB-3 and WEB-4: verdicts in doubt-by-a.md (WEB-3 stands with changes, WEB-4 stands)

## RT-7: done, commit 882d70729b
- Files: `packages/client-runtime/src/state/session.ts`, test in `src/state/session.test.ts` ("keeps asking for permissions while the host is failing").
- Before: new test fails (never settles again after the 15 s retry; a/rt7-before.txt). After: 36 tests in 7 files pass, the saved reproduction included (a/rt7-after.txt); web 33 and mobile 53 permission tests pass. Lint 0, typecheck 0 (run together with RT-3).
- Retries now 2, 5, 15, 16, 32, 60, 60 ... s, only for transient failures, only while the connection is up and something shows the state (idle 5 min ends it).

## RT-3: done, see next commit after 882d70729b
- Files: `packages/client-runtime/src/rpc/session.ts` (`probe`), test in `src/jones/rpc/sessionStreamIsolation.test.ts` ("a probe reads the host's clock again").
- Before: expected 600000 to be 0 (a/rt3-before.txt). After: 368 tests in 36 files pass (rpc, connection, clock, all stories; a/rt3-after.txt). Lint 0, typecheck 0.

## RT-1: done, commit 7ebb74745e (after B's verdict)
- New helper `keepSubscribed` in `packages/client-runtime/src/jones/sync/sessionResubscribe.ts` (1, 2, 4 ... 30 s; back to 1 s after 30 s open; an `EnvironmentAuthorizationError` ends it; stopping clears the timer). Used by the Workstreams controller and by the sidebar profiles transport. Workstreams transport also reports a clean end. No socket is opened, writes stay single.
- Tests: `jones/sync/sessionResubscribe.test.ts` (3), `workstreams/personal/controller.test.ts` (3), `sidebarProfiles/controller.test.ts` (2), all in existing files.
- Before (old controller and transports): 9 failed, 59 passed, the 4 saved reproductions and 5 new tests (a/rt1-before.txt). After: 68 passed (a/rt1-after.txt).
- Also: web unit tests for workstreams, profiles and state 322 passed; web browser tests with the real controller 119 passed in 4 files (a/rt1-browser.txt); mobile workstreams 12 passed. Lint 0, typecheck 0.
- Known: the "Couldn't sync" notice can flash for about 1 s on a single failure; it stayed for good before.
- Not tested: a real server with a failing database, a phone.

## RT-6: done for the reads, commit a661da17d2 (after B's verdict: decisions get no limit)
- `packages/client-runtime/src/jones/worktreePublish/http.ts`: list and policy 15 s (plus `waitMs`), inspection 120 s, error `network_error`/0. Decide, update policy and reclaim: no limit on purpose, with a test that pins it.
- Test in the existing `src/jones/remoteAdmission/index.test.ts`, because the browser test of the publish page is in open pull requests.
- Before: 4 failed, 14 passed (a/rt6-before.txt). After: 18 passed; whole remoteAdmission folder 36 (a/rt6-after.txt). Publish page browser test 2 passed.
- Open: a stuck decision still keeps Approve/Deny disabled on that card until the socket fails or the page is reloaded. Needs the server fix from B's verdict first.

## Final checks on a661da17d2
- Strict boundary 0, test budget 0 and 0, whole `packages/client-runtime` suite: 346 files, 3476 passed, 1 skipped (a/final-client-runtime.txt). Lint and format of all changed files clean, typecheck 0.

All five items done. Worktree clean, no background job, nothing pushed.

# Second assignment: one sweep of the unread shared areas (no commit made)

## SH-1 (medium, fix ready, HELD for B): an update check re-reads every older build, every time
- Where: `packages/shared/src/jones/jonesActions.ts`, `observe()`, between the `listed.head_sha === input.installedSource` skip (line 850) and the run read (line 854).
- State: no exact target is asked for, main is ahead, and nothing newer than the installed build is ready yet (building, cancelled or failed). The check then walks all listed runs (up to 3 pages of 50). Each older successful run costs one run read, then the remembered ancestry says "behind" and it is dropped. The ancestry is remembered, the run read is not.
- Who: a service host that is NOT enrolled as a follower (15 s after start, then 4 min after each check ends, `apps/server/src/jones/updates/service.ts:1443-1451`), and the desktop app (hourly, `DesktopUpdates.ts:85`). NOT affected: enrolled followers, they ask for their laptop's exact build (`JonesUpdater.ts:580-586`), so the list is filtered by commit.
- Measured, real list of the Linux workflow replayed through the client (a/sweep/real.mjs, real-before.txt, real-after.txt): before 221 requests for the first check, 112 for each later one. After: 113, then 4.
- Estimate, not measured on a host: one real run read took 0.53 s here (one sample), so about 1 min per check and roughly 1,300 requests an hour per service host, against GitHub's 5,000 an hour for a user. The mac workflow lists three event types and was not measured.
- User sees: "checking" for about a minute instead of seconds, during which the desktop refuses other update actions; with several such hosts on one account, checks that end as rate-limited.
- Proof: new test "reads no run whose source the installed build already contains" in `jonesActions.test.ts`. Before: 1 failed, 227 passed (a/sweep/actions-before.txt). After: 232 passed in 2 files (a/sweep/actions-after.txt).
- Patch with test: a/sweep/actions-older-runs.diff, applies on a661da17d2. Checks on the patched tree, then reverted: format, lint, shared typecheck, strict boundary, test caps all 0 (a/sweep/actions-checks.txt).
- #2105 does not change the file (same fault there). No open PR changes it or its test.
- For B to attack: (1) a run listed as success whose own page now shows a failure is no longer counted in the check's evidence when it is older than the installed build; (2) the ancestry memory holds 256 pairs, first in first out; a mac with three event types can list more than that; (3) one ancestry request now comes before the run read, so an error there is reported for that step.

## Dropped
- `validateReceipt` against later launcher results: unconfirmed/unreadable are only codes on an unfinished phase, a later real result is accepted. Its `later` map covers every move the server ledger makes.
- packetV1 on huge pasted text: 16 MB base64 and 12 MB Markdown, at most 24 ms, no overflow.
- Stage attempts left by a crash: swept by the desktop. 1000-transaction bound in nativeWriterFence: the helper's retention removes old ones.
- nativeWriterFence `initializeLease`, lease without witness file: already handled in #1979 and #2105. A hard crash between the two writes may still leave it; read only, not proved. Report only, file is in #1979, #2074, #2105.
- `linkedSendReceipt.ts` new required `notice`: built on the answering server and only encoded as a tool result, never decoded from a peer or storage.
- `routingIndex.ts` environmentId is optional. `jarvisStatus.ts`: an unknown delivery code drops only the last delivery, not the status.
- `authoredContextHandoff.ts` limits (1600, 32): the writer enforces the same limits first.
- Closed value lists that could only fail on a future value: no such value exists, speculative.

## Read
- In full: client-runtime installPlan `model`, `stages`, `presentation`, `diagnosticReport`, `progress`; updates `executor`, `installEligibility`, `targetStatus`; designRequests `packetV1`, `route`; `voice-review.ts`. shared `jonesActions`, `jonesActionsStage`, `nativeWriterFence`. contracts: `tolerantDecode`, `ingressProvenance`, `deliveryEvidence`, `providerRuntimeIdentity`, `authoredContextHandoff`, `guardedThreadSettlement`, `activeThreadExpectedPosition`, `devicePresentation`, `installCopies`, `settlementJournal`, `shellDestinationFence`, `sidebarProfiles`, `threadAttention`, `uiVariations`, `userResponseRequest`.
- In part, only what changed since 2026-11-15: contracts `clientLaunch`, `jonesOperations`, `jonesUpdates`, `linkedThreads`, `queuedSteerBatch`, `remoteAdmissionHttp`, fleetUpdates host and http, `remoteTaskObservation`, `threadContentEvidence`, `threadSelfConfiguration`, `workQueueMetadata`, `workspaceRecreation`, `workspaceRetirement`, `workstreamsPersonal`, `workstreamsPersonalRpc`, `installPlan` (first 330 lines of the change), `environmentHttpGroups`, `organizationMetadata`, and the files added since then (attentionInbox, historyMirror, jonesUpdateDiagnostics, linkedSendReceipt, requestManagement, routingIndex, settingsHealth, superwhisper, threadChecklist and its ordering, workstreamsPersonalHttp, accountRouting, hostStartAdmission, dispatcher, jarvisStatus, repoFreshness, workspaceInspection, remoteAdmissionReview).
- Not read: every other file in `packages/contracts/src/jones` (for example goalContinuity, progressTripwire, desktopThreadMonitor, fleetCheckpoint, threadWait, slotPool, settlementRestore, threadGoal, taskRoster, taskContinuation, dispatcherRpc, repoFreshnessRpc, threadChecklistRpc), and other `packages/shared/src/jones` files.

# Third assignment: MOB-1 DONE, commit 0c23e6eb097cd9d49c4633d9e1d01c4633d91b51 on local branch cloud/harden-20261225-jace-jones-code-clients-dispatcher-history (from main 3f4d686a53, not pushed)
- Files: `DispatcherFailureRecovery.tsx`; tests in `OrchestratorAnswerNotice.test.tsx` (free, registered), which now mounts the real `DispatcherFailureRecovery`.
- Based on web/doubt-MOB1-variant.diff, with two changes, each proved by a test that fails on the variant (a/mob1/variant.txt: 3 failed, 21 passed):
  1. The variant dropped a card showing "Could not save dispatcher recovery." once its request left the view. A card with an error of its own now stays.
  2. The variant never loaded the original run after a later refusal, so the notice was not saved and would go when the refusal leaves the window. The automatic load is now skipped only while nothing is wrong.
- "Send again" (#2087): needs its failed run and message in view, and such a card is never left out. A record with a retry, failure or attention is not "finished". `settleDispatcherRetry` appends a record without a final status, so it is not finished either.
- Tests: main 1 failed, 23 passed (a/mob1/before.txt); the older rejected fix 4 failed on an earlier version of the tests (rejected-trial.txt); now 24 passed. All mobileOrchestrator tests: 272 passed in 18 files.
- ms per streamed update, median of 60, two runs, 12 turns and 75 tool calls in view, only this component mounted (a/mob1/perf.txt): main 0.55-0.57 / 7.5-7.8 / 23.7-24.4 / 87.1-87.4 for 0 / 100 / 300 / 1000 records; fixed 0.53-0.58 / 1.2-1.8 / 2.8-3.7 / 7.7-10.9. History requests 0 / 100 / 300 / 1000 -> 0.
- Checks: format, lint, strict boundary, test caps 0 (a/mob1/checks.txt). Mobile typecheck FAILS ON MAIN with one error, OrchestratorComposer.test.tsx:3765 TS2554 (a/mob1/typecheck-main.txt); the same single error with this change, none in these files.
- Left: finished records of other Dispatchers still mount a card and a thread subscription each, but ask for no history. Records are still never deleted.
- Not tested: a phone, a real server, a real history download.

# Fourth assignment: CI-1 DONE (commit cf66c5fb99) and CI-4 DONE (commit 207ee7c917)
Local branch cloud/harden-20261225-jace-jones-code-clients-ci-changed-paths, from main daeec51de1, not pushed. Merges cleanly with main 37517e1898 (5 test files that load the selection pass on that merge).

## CI-1: jobs are chosen from the tested merge's own change (first parent..merge)
- Differs from the trial patch: only when the first parent is the event's base or `gh api compare` proves it is on the base branch. Without that check the trial leaves out a lower branch's files when GitHub's test merge still sits on another branch (test: trial patch fails, mine passes). Seen in real runs: 0 of 87.
- Compare call: 27 of 87 measured runs (31%). Call fails or answers oddly -> old diff, old list (tested).
- Tests: selection.node-test.cjs main 15/16, trial 15/16, fix 16/16. Case A alone also fails on main. All scripts/jones/ci/*.node-test.*: 574 pass, twice (after each change).
- Real depth-2 merges with the real compare call: 5 runs gave the lists of the measurement.
- Measurement, 133 completed PR runs of 25 Dec, 110 classified, 87 with an exact diff: 0 with a file that today's list lacks, 0 empty. 16 select less. Saved 261 of 9,037 runner minutes (2.9%); 55 runs that finished: 230 of 5,345 (4.3%), 10 select less. Subtract about 10 min: the install rehearsal job runs in 7 of them instead of the web shards (1.4 min each). 117 of the 261 min depend on the compare call.
- Scripts and outputs: a/ci1 (measure.cjs, measure.txt, real-e2e.cjs, before*.txt, after.txt, trial.txt, all-ci-tests*.txt).

## CI-4: server tests now run for the mobile undo action, its test ports and web bootError.ts
- The scanner missed vi.importActual<...>("..."): proved (it names both files once it accepts a type argument; its new assertion fails with the old pattern).
- Left: apps/server/src/jones/upstreamPointers.test.ts also scans all of apps/desktop/src. A desktop-only PR does not run it. A row would start the server suites for every desktop change, so it is not added.
- Open PRs #2074 and #1993 list linux-changes.cjs on GitHub (#1993 also selection.node-test.cjs). Their copies are byte-identical to older versions of main (46d6079097, f2bc57231b): stacked PRs with a base branch behind main, no change of their own. The files are free.

# Fifth assignment: sweep of packages/contracts/src/jones. DONE, no proved finding, nothing changed
Read on main 37517e1898. By reading only: no test was run and no patch was tried, because no candidate reached a state shown to occur.

## Read in full
All 119 source files in packages/contracts/src/jones and fleetUpdates (list compared by script with `ls`: a/readlist.txt). Left out: test files, fixtures, fixtureModules.d.ts. Also compared: every file that existed on 19 Nov against that version, and every newer file with later commits against its own first version.
Writers were read only where a limit, value list or flag looked reachable, not for every field.

## Not proved, low: a machine name over 64 characters would block an install plan
- packages/contracts/src/jones/installPlan.ts: device `label` has at most 64 characters. apps/web/src/jones/installStatus/entrypoints.ts `selectionFor` sends `device.label` uncut. Names set in settings are capped at 64, the server's own machine name (apps/server/src/environment/ServerEnvironmentLabel.ts) is not.
- Effect if it happens: the start or edit request is refused. Workaround: name the environment in settings.
- No machine with such a name was seen. Not reproduced. Possible fix: cut the label to 64 in `selectionFor`. Not tried.

## Looked at and dropped
- Closed lists and required fields against older peers: every new field in an existing struct since 19 Nov is optional or has a default. New inbox kind `start_failure` goes only to clients that list it. Dispatcher `run_failed` came 35 minutes after the feature itself (6 Dec), later states use open strings. Question target of Superwhisper is behind `questionTargets`. Work queue results decode a later version as unavailable.
- `WorkstreamsPersonalError` (`authority_required`, `operation_pending`) and `ThreadChecklistErrorCode` (two codes) grew: an older client gets a generic failure in place of the exact message. Only the error text; cannot be repaired in released clients.
- Limits, writer cuts or checks first: worktreePublish, organizationMetadata, linkedThreads, update progress and receipts, threadWait, threadResultDependency, threadReferenceExcerpt, destructiveGuardHold, remoteTaskObservation, remoteAdmission(+Review), threadTimelineMetadata, repoFreshness times and counts, slotPool generation and request key.
- linkedThreads handoff.ts 132/150: local thread title uncut against 512. No such title shown to occur.
- jonesOperations receipt reason max 1024: all launcher reasons are short codes today.
- Capability flags: settlementRestore, settlementOrigins, threadContentEvidence, queuedSteerBatch v2 and scheduledTaskGateScripts have server code or routes behind them. Presence only, behaviour not run.
