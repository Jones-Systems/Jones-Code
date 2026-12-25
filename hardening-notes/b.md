xhigh

# B: web and mobile. Notes

## Cross-checks 1 to 4: done (verdicts in doubt-by-b.md)

- CI-5 STANDS (real installs compared). CI-3 STANDS (98,808 differential cases + 40,000 ownership cases, 0 differences; 74 of 74 tests; open #1932 changes the same two files). RT-1 STANDS (retry all but an authorization error; Workstreams retry belongs in the controller). RT-6 STANDS WITH CHANGES (limit reads only, never decisions).
- New: a publish decision is interrupted on the server when its page is closed mid-push (server file, see RT-6).
- Worktree clean, nothing committed. Next: WEB-1, MOB-2, MOB-4; WEB-3 and WEB-4 after A's verdict.

## WEB-1: FIXED, commit 907f58f4a7 "perf(web): stop redrawing the idle sidebar every second"

- Open question settled: yes. With the plain minute clock (WEB-1.patch) a wake whose 50 ms timer is cancelled by any thread change stays hidden until the next minute. So that patch is not used.
- Fix: `useThreadStatusFilter.ts` follows the minute clock plus a snapshot "last snooze end that has passed", checked on the same second clock as today but rendering only when it changes. No change in Sidebar.tsx (taken by open PRs).
- Real sidebar in Chromium, 6 idle seconds: before 6 renders / 78, 150, 303 ms at 60 / 300 / 900 threads; after 0 renders, 0 ms. Wake shown after: 130 to 1052 ms; before 800 to 1044 ms (same, incl. the two race cases).
- Test (extended useThreadStatusFilter.browser.test.tsx, current and legacy layout): before 2 failed (20 renders in 20 idle seconds), after pass. 31 files / 644 tests pass (threadStatusFilter, sidebarProfiles, workstreams, Sidebar.browser). fmt, lint, web typecheck, strict boundary (0 violations), test caps OK. #2105 does not touch these files.
- Only difference left: with the activity window on (off by default), a thread that leaves the window does so on the minute, up to 60 s later than before.
- Browser tests: scratch b/bt.sh runs apps/web tests with the preinstalled Chromium (symlinked under the build number Playwright wants).

## WEB-3: FIXED, commit c32bca6c75 "fix(web): keep a half-typed answer to an agent's question through a reload"

- As A recommended: own small storage (one localStorage entry per request), not the question's composer draft. New Jones module `apps/web/src/jones/questionAnswer/savedAnswers.ts`; two-line hook in `questionAttachments.ts` (read at module load, save on change), one line in `connection/platform.ts` (removed environment). Recorded in `scripts/jones/boundary/fragments/question-answer-field.json` (no open PR changes it; inventory.json, features.json and checks.json are taken, so not touched). All other files free too; #2105 does not change them.
- Tests in `jones/attentionNotifications/answerDraftBridge.test.ts` (extended, already registered): two or three page loads on one storage with the real stores. Before: 4 failed / 13 passed (answers `{}` after the reload; the text of a question stopped meanwhile lost). After: 17 passed. Cases: typed + chosen kept, option instead of text, stopped meanwhile (text in the message box, storage empty), answered elsewhere (nothing left), removed environment only, damaged entry, full storage.
- Checks: 6 unit files, 34 browser files (505 tests) around questions, dock, superwhisper, attachments, connection; fmt, lint, web typecheck, strict boundary (0), test caps OK. Real Chromium storage checked with a throwaway test (attachment counts are not stored).
- Left as is: a saved answer whose thread is never opened again stays in storage (same as saved message drafts). The question position is not restored (starts at the first question). Not tried in the running app.

## WEB-4: FIXED, commit caa4f4fa02 "fix(web): say when a reconnect cuts off a checklist change"

- `apps/web/src/jones/threadChecklist/checklistParts.tsx`: `failed()` returns true and shows the existing toast for every failure. No new strings. No open PR in that folder; #2105 does not touch these files (it carries #2014, which gives a repeated add the same item ID, so a second press cannot double it there).
- Test in `ThreadChecklistPanel.browser.test.tsx` through the real commands, with a connection runtime that interrupts: add (text stays), check (box goes back), remove (no "Removed" notice). Before: 1 failed / 14 passed (no notice at all). After: 15 passed.
- fmt, lint, web typecheck, strict boundary, test caps OK. Not tried with a live server.

## MOB-2: FIXED, commit 92d7c3904b "perf(mobile): parse each Dispatcher answer once, not on every streamed update"

- `apps/mobile/src/jones/mobileOrchestrator/answerNotices.ts`: parsed answer kept in a WeakMap by message object. Free file, not in #2105.
- Per update with 5 / 10 / 50 answers: before 10.8 / 16.2 / 87.0 ms, after 0.01 / 0.02 / 0.12 ms (Node, synthetic answers with 12 bullets).
- Test in `answerNotices.test.ts`: before 1 failed / 24 passed (3 reads of the loaded answer in 3 streamed updates, expected 0), after 25 passed; a corrected answer is read again. 18 files / 259 tests in mobileOrchestrator pass. fmt, lint, mobile typecheck, strict boundary, caps OK. Not measured on a phone. No gain for a Dispatcher whose replies carry no answer header.

## MOB-4: FIXED in the sidebar only, commit 8b7db57cd0 "fix(mobile): move a thread past the neighbor shown now in the sidebar"

- `apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx`: the handler is now `useMobileWorkstreamMove` (new hook in Jones-owned `apps/mobile/src/features/workstreams/listProjection.ts`, built on the existing `useStableCallback`). The upstream-owned file gets shorter; no boundary record needed.
- Test in `Controls.operations.test.tsx` (already registered for jsdom): real row builders, rows redrawn only when `threadListRowsAreEqual` is false; b of a,b,c settles, then Move up on c. Without the stable callback: 1 failed / 12 passed (move aims at the settled b, which does nothing). With it: 13 passed. The seam is the hook, not the mounted sidebar or the real LegendList.
- 59 files / 285 tests in features/threads, home and workstreams pass; fmt, lint, mobile typecheck, strict boundary, caps OK.
- LEFT: `HomeScreen.tsx:609-617` has the same fault, file is in #2027 and #2105. Later fix: replace the function there with `useMobileWorkstreamMove(workstreams.enabled, threadListItems, handleMoveThread)`.

## Report-only items: none is free (openprs, 25 Dec)

- WEB-2 personalNotifications.tsx: #1993 (lines 202+; #2100 no longer listed). WEB-5 settlementNotifications/controller.ts: #2054. MOB-1 DispatcherFailureRecovery.tsx: #1943 #2087 #2105. MOB-3 MobileOrchestratorScreen.tsx: #1993 #2103. MOB-4 HomeScreen.tsx: #2027 #2105.

# Second round: bounded sweep (FINISHED, one pass)

Branch `cloud/harden-20261225-jace-jones-code-clients-b-sweep` in /home/user/wt/b, from origin/main 54eda066fb, no changes yet.

Read in full so far: updates/{JonesBuildStatus,ExactSourceUpdateAction,ProductionExactSourceUpdateAction,JonesUpdateControls,JonesSidebarProviderUpdatePill,DesktopBackgroundPreparation,clientUpdateBanner,installedSourceObservation,disclosure,ProviderUpdateNotice,providerUpdateController,useProviderUpdates,providerUpdateNoticeStore,providerRunOutcomes}; installStatus/{execution,executionJournal,connectionHost,webReviewAuthority,useInstallPlan,InstallStatusPoller,bulkUpdates,checkFeedback,Elapsed,InstallStatusPage,InstallStatusSidebar,migrationLimit,MigrationLimitInput,panelUi,production}; client-runtime updates/executor.ts. In part: providerUpdateObservation (1-80), actionJournal (1-420), productionReview.browser.test.

Candidates, NOT proved yet, both in `apps/web/src/jones/updates/JonesUpdateControls.tsx` (free, not in #2105):
- C1: `run()` calls `showOperationFeedback(result.message, ...)` for an ACCEPTED download or install too, so "Operation <id>: running." / "Request accepted. ..." is drawn as a red alert, first in the status line, until the next request. Messages of a native plan hand-off ("handled") are useful and must stay visible, but not as an error. Test place: productionReview.browser.test.tsx.
- C2: "Read operation status" says nothing when the read fails: `readUnresolvedJonesExecution` returns silently on "stop" (no read right, timeout, wrong receipt); only a journal or native error reaches the catch. Check in `run()` relies on the silent return, so tell the button only.

Next: entrypoints, actions, services, InstallPlanController, ManualInstallClosure, finishPlan, recoveryReview, InstallStatusPanel; then remoteAdmission, workQueue, ThreadChecklistRow after 200, mobile-nitro Jones parts.

### Sweep finding U-1 (fixed, commit 6cfb05f4bd on cloud/harden-20261225-jace-jones-code-clients-b-sweep)
JonesUpdateControls: accepted / cancelled / stopped requests drawn as red alert and hide progress; failed "Read operation status" silent.
Before: b/upd/dump.txt and b/upd/before.txt (1 failed / 44 passed). After: b/upd/after.txt (28 files, 583 passed). fmt, lint, web typecheck, strict boundary, caps OK.

### Sweep finding R-1 (fixed, commit 2d51a6ef26, legacy review only, minor)
remoteAdmission/store.ts refresh(): an unconfirmed decision never cleared once the request left the V1 list (denied/dispatched). Before b/ra/store-before.txt (1 failed/19), after b/ra/store-after.txt (99 passed).

### Sweep finding R-2 (report only, controller.ts and ReviewPage.tsx are in #2092/#2105 and others)
packages/client-runtime/src/jones/remoteAdmission/controller.ts:867-873 denyOlderThan: a failed page read just ends the loop. First page fails: result matched 0, no error, ReviewPage.tsx runClearOlder says "No held requests older than X." Later page fails: "Denied N requests older than X", rest not mentioned. Proof b/ra/deny-older.txt.

### Sweep finding W-1 (true but not worth a push; patch kept in b/wq/thread-status-clock.patch, not committed)
RequestThreadStatus.tsx:28 follows the second clock for every row, working or not. 200 idle rows measured: one render per second of 0.5-1.2 ms. Proved (5 renders in 5 idle seconds, 0 after), but the cost is too small for an owner to notice.
workQueue: all non-test files read, UnifiedQueuePage from 990. Nothing else.

### Sweep finding K-1 (fixed for web, commit 50e201840a)
ThreadChecklistPanel.tsx handleAddItem and ThreadChecklistChatCard.tsx handleAdd cleared the add field on success whatever stood in it, so the next item typed while the first was in flight was wiped. Before: b/chk/before.txt 2 failed / 14 passed; after: b/chk/after.txt 16 passed. fmt, lint 0, web typecheck 0, strict boundary 0, caps 10/0. The two source files are free; the test sits in ThreadChecklistPanel.browser.test.tsx, which only our own #2123 changes (elsewhere in the file; git merge-tree with every clients branch is clean).

### Sweep finding K-2 (report-only, file taken by #2014 and #2105, same code in #2105)
apps/mobile/src/jones/threadChecklist/ThreadChecklistRow.tsx:133 setDraftText("") on success: same loss as K-1 on the phone. Proof b/chk/mobile.txt, test b/chk/mobile-checklist.test.tsx.txt (M1).
### Sweep finding K-3 (report-only, same file)
ThreadChecklistRow.tsx (openChecklist / targetChecklistId near the end of ThreadChecklistRow): when the open checklist is deleted elsewhere the sheet stays open as an empty "Checklist"; targetChecklistId becomes null, so Add sends no checklistId and the item goes to the thread's first checklist, while the sheet goes on saying "No checklist items yet." Proof: same files (M2). Small fix: close the sheet when openChecklistId is not "" and no longer listed.

mobile-nitro: Jones changes read as a diff against the merged upstream commit ba148309d8 (nitro src/jones in full). Nothing else found.

### Dropped after a check
- UnifiedQueuePage.tsx PromptSourceDiscovery: after a failed re-check the Sources popup still says "Prompt review: Ready", but the page itself says "Recent voice prompts are unavailable." The failure is shown (b/wq/recheck.txt).
- InstallPlanController.tsx wake(): a background read error stays in the panel after a later good pass, but the desktop requests are typed as never failing; no realistic trigger found.
- InstallStatusPanel.tsx migration limit draft is tied to the plan revision: by design (a reviewed value never follows another plan).

### Final checks for the three sweep commits (6cfb05f4bd, 2d51a6ef26, 50e201840a)
remoteAdmission browser tests 12 files / 196 passed (b/ra/browser-after.txt); unit tests of remoteAdmission, installStatus, updates 18 files / 419 passed (b/unit-final.txt); fmt 0, lint 0, web typecheck 0, strict boundary 0, caps 10/0. All 10 files unchanged on main 3f4d686a53 and in #2105; merges cleanly with main, #2105 and the clients web branch.

## Follow-up after #2105/#2014/#2027 (branch cloud/harden-20261225-jace-jones-code-clients-b-next2, from 363580b349, not pushed)

- K-2 + K-3 fixed: `f204de6022`, `ThreadChecklistRow.tsx`. Tests in `apps/mobile/src/jones/descendantApproval/DescendantApprovalCard.test.tsx` (registered, free). Before 2 failed / 9 passed, after 11 passed (`b/next/checklist-before.txt`, `checklist-after.txt`).
- MOB-4 home screen fixed: `796462c019`, `HomeScreen.tsx` uses `useMobileWorkstreamMove`. HomeScreen itself is not mounted in a test; the hook test in `Controls.operations.test.tsx` covers the lookup and fails with the old inline form (`b/next/home-before.txt`).
- 18 files / 1569 tests passed, fmt, lint, mobile typecheck, strict boundary clean.
- OPEN: test caps fail. apps/web is over on main itself since #2123 merged (166336/101384 = 1.641, cap 1.64, 16 lines over). apps/mobile: 363580b349 already 19 lines over (1.812, cap 1.81), with these commits 93 over (31137/17147 = 1.816). Needs the lead: re-baseline with justification or fewer test lines.
- The older local branch `...-b-next` holds a first, longer version of the same two commits; do not use it.

## Requests page job (branch cloud/harden-20261225-jace-jones-code-clients-requests-page, from daeec51de1, not pushed)

- R-2 fixed `041d44349e`: ClearOlderResult.incomplete; page says "Not every request could be checked. Try again." Before: 3 failed / 14 passed (b/ra2/r2-before.txt), page test failed (r2-page-before.txt). After: 17 passed, page file 33 passed.
- RT-4 STANDS, proposed fix DISPROVED: an unchanged cursor can come back although the evaluator policy changed (RemoteAdmissionIntake.updatePolicy does not bump jones_remote_admission_review_state) and recovery evidence is read live (ReviewService item()). Skipping the read keeps outdated values (rt4-skip-variant.txt). Fixed `9e319ef9c6` by reading the opened older pages again. Before 1 failed / 17 passed (rt4-before.txt).
- RT-5 STANDS, proposed `.catch(() => undefined)` DISPROVED: warning gone, old held list stays (rt5-swallow-variant.txt). Fixed `6264ae08ea`: repeated reads with backoff, warning stays. Before 3 failed / 18 passed (rt5-before.txt), after 21 passed, 8 runs in a row.
- Final: client-runtime remoteAdmission 43 passed, web remoteAdmission 12 files / 207 passed, fmt, lint, both typechecks, strict boundary, caps (no FAIL; web 1.631, client-runtime 2.317).
- Not done: translation catalogs (six open PRs change them); `node scripts/i18n-check.ts` cannot run on main here (GT CLI cannot load TypeScript).

## Last sweep: InstallStatusPanel markup and scripts/jones/pr-visuals (base 37517e1898)

Read in full: InstallStatusPanel.tsx 300-3615, checkPanel/refreshDeviceEvidence/stop/cleanup handlers in actions.ts;
all 11 source files of scripts/jones/pr-visuals plus registry.json and the workflow. Tests only searched.

Committed (branch cloud/harden-20261225-jace-jones-code-clients-b-last-sweep):
- jones-pr-visuals.yml passes --keep-scratch: the runner deleted two installed copies before it was discarded.
  Real CLI with a stand-in browser step, 4 unchanged frames: last capture -> done 15.8 s before, 1.7 s after, same bundle.
  CI, 13 runs: gap 21.7-54.1 s; 4 unchanged frames 21.7-34.6 s. No text test added (nothing to assert but the flag).

Report only, InstallStatusPanel.tsx is changed by #2041:
- LS-1 refreshAll (1152): each check overwrites the one message line, so a failed computer is replaced by the next
  success ("Could not refresh VPS" -> "Refreshed Mini." -> "Refreshed Test."). Proof: b/ls/panel-proof-tests.patch.
- LS-2 while Done is saving, the Include boxes (2129), All (1995) and None (2016) stay enabled; a change made then is
  dropped without a message by setDraft(null) (791). Proof same patch; trial b/ls/edit-while-saving.trial.patch
  (72 existing + 1 new pass, b/ls/zz2.log).

Report only, pr-visuals:
- LS-3 time limits stop only vp (export-tree.mjs 61-66, runner-tier2.mjs 94-99): vitest survives and keeps the pipe
  open, 'close' never comes, the command hangs and clean-up never runs. Shown with the real vp test run (b/ls/spawn-timeout.mjs).
- LS-4 Ctrl-C leaves the scratch copies in the temp folder (no signal handling; 661 MB after the first export, before install).
- small: --camera export unpacks 661 MB for 160 KB (3 s against 0.1 s).

Dropped: "Edit devices" from a detail view shows no Done (tested flow: Back to all devices, Done); tier 2 ignores the e2e
exit code (no state found with a passed report and clean cleanup but a failing exit).
