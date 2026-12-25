# mirror, sweep 1b (follow-up to mirror-sweep1.md)

STATUS: in progress. Effort: xhigh. Worktree /home/user/wt/mirror, six uncommitted trial files (none pushed).
Resume order: item 4 (nearly done) -> item 2 (search worker) -> item 1 (query plans) -> item 3 (callers).
Scratch scripts: /tmp/claude-0/s/643001522561/scratchpad/mirror/{m1-diff.mts,m1-cap.mts,inspect-main.mts}

## Item 4: M1 trial fix (root listing), inspect.ts `read`

- Old and new listing compared on 60 generated repositories (seeds 1, 77, 4242), 3,013 folders: 0 differences.
  The comparison can fail: a mutant that checks only first files loses 41 names, one with no filter shows 533 extra.
- The first trial (reported in sweep 1) had two defects, now fixed in the worktree:
  (a) each round was capped at 20,000 paths and then moved past the cut-off files, so they were never checked;
  (b) there was no cap on the total: 60,000 ignored files meant 44,681 checks where main does 20,000.
  Now one budget of 20,000 checks for the whole listing (main's limit), spent on names still hidden, rest counted
  as `entry_limit`. Omission counts match main on all three shapes in m1-cap.mts to within one or two.
- Limit that stays, same as main: a folder whose first permitted file comes after 20,000 checks is not listed; `entry_limit` says so.
- New test "lists a folder for any permitted file in it and never one that holds only hidden files": being verified.

## Item 2, 1, 3: not started (only source read so far: supervisor.ts, processSlot.ts, guardian.ts, cliConnection.ts, fileWriteSerialization.ts)

### Item 4 result (done)

New test passes on main and on the trial fix, fails on both mutants; the M1 test still fails on main; whole file 4/4 with the trial.

## Item 3 lead (unproven yet)

WorkspaceFileSystem.ts writeTarget -> refreshContentAfterWrite: any index failure becomes "write-file failed" after the file is
already written; supervisor.enqueue refuses refreshContent when the residency was evicted/lost. Need reachability proof.

## M9 HIGH bug (item 3): a save is reported as failed although the file was written; the next save then hits a false "changed on disk"

- Where: apps/server/src/workspace/WorkspaceFileSystem.ts:751-767 (Jones edit in an upstream file): every failure of
  refreshContentAfterWrite is mapped to operation "write-file". Refusal comes from serverCompute/supervisor.ts enqueue
  ("refreshContent" and residency not ready -> "unavailable").
- Trigger (default 2-worker pool): content search in project A, then file search + content search in 4 other projects
  (9 residencies > 8 slots, ordinary eviction), then edit an existing file in A. Also after any worker crash.
- Effect: "Could not save file" toast, text IS on disk; the web client keeps the old revision
  (apps/web/src/components/files/fileSaveSessions.ts persist: only interrupted/unknown outcomes add the new one), so the
  next keystroke's save is refused as WorkspaceFileChangedError against the user's own text. Lasts until the next
  content search in A.
- Evidence: scratch mirror/w-save.mts (real ServerCompute, real workers, real files): `node w-save.mts kill`, `evict 4` FAIL; `evict 3` ok.
- Intent per scripts/jones/boundary/features.json "server-parallel-workers": absent indexes get no content scan. No test pins the failed save.
- PR overlap: none (no open PR touches WorkspaceFileSystem.ts / WorkspaceEntries.ts).
- Trial fix: in progress (log a warning and return success, as the new-file branch already does).
  Harness for real workers: mirror/harness.mts. Newer Git 2.51.0 being built in mirror/git-new/inst/bin/git.
- M9 update: confirmed on unmodified main code with Git 2.51.0. Trial fix in worktree: WorkspaceFileSystem.ts writeTarget logs a
  warning instead of failing (7 lines shorter in effect, same as the new-file branch). New test in WorkspaceFileSystem.test.ts
  "keeps a save whose content search index is gone, and the save after it": fails on main, passes with fix; 30 tests pass.
  Observation, accepted cost by design: each overwrite save with a resident content index waits for a reindex: 7 ms -> ~900 ms in a 46,214-file clone.

## Item 2: search worker crash / hang / restart (mirror/w-crash.mts, real workers)

- Frozen worker (SIGSTOP): in-flight search errors after 31.0 s, search sent to a frozen idle worker after 10.0 s; frozen process is
  killed and reaped, next search ok in 0.3-1.2 s; no leaked children or timers; process exits by itself.
- M10 (being analysed): worker killed WHILE THE INDEX IS STILL OPENING -> every later search in that project fails in 0-1 ms with the same
  error, no worker is started. Suspect: LayerMap/RcMap caches the failed layer for its 15 min idle time.

## M10 MEDIUM-HIGH bug: one temporary worker fault leaves a project's search dead until a run finishes there

- Where: apps/server/src/workspace/WorkspaceEntries.ts:418, 529, 821 (provide(workspaceSearchIndexes.get(key))) + WorkspaceSearchIndex.ts:75
  (LayerMap idleTimeToLive 15 min). effect RcMap.get drops only interrupted lookups; a typed failure stays cached and each retry
  restarts the 15 min. The Jones worker pool added temporary open failures (unavailable, worker-exit, queue-timeout, queue-full, protocol).
- Evidence: mirror/w-stuck.mts: worker killed while opening -> file search still failing in 0-1 ms at t+42 s, no worker started, while other
  projects work; heals only via WorkspaceEntries.refresh (RunFinalizationService.ts:202 after a run, or saving a new file) or restart.
- Fix idea: invalidate the key when opening failed for a pool reason; keep "finder-create"/scan timeout cached, because a failed open
  retires the worker with up to 3 other projects' indexes. PR overlap: none.
- M10 update: also reached by plain congestion: both workers hung on other projects -> third project's open gives queue-timeout after 10 s ->
  that project still fails in 0-1 ms after the workers recovered (mirror/w-busy.mts). Trial fix in worktree WorkspaceEntries.ts (helper
  searchIndexLayer, 3 call sites); tests in jones/workspace/residentContentWrite.test.ts ("a failed open with ..." x3: 2 fail on main, all pass
  with fix; finder-create stays cached on purpose). Real-worker scripts w-stuck/w-busy recover on the next search with the fix.
- M6 END TO END (mirror/w-m6.mts, unmodified main code, Git 2.51.0, 46k-file clone): `.ignore` re-includes a Git-ignored symlink ->
  content search fails 6 of 6 times, also 2.5 s later; 6 workers killed, the other project's index lost each time. The index never
  survives its warm-up, so content search never works in that project. Raise M6 from LOW-MEDIUM to MEDIUM-HIGH. Same setup with a
  real folder is fine. With the trial fix: 6 of 6 ok, 0 workers lost.

## PAUSED HERE (ordered). State and next steps

Correction to the STATUS line at the top: items 4 and 3 are done, item 2 is nearly done, item 1 is not started.
Worktree: ten uncommitted trial files, UNFINISHED, nothing committed or pushed. One patch per finding in mirror/patches/:
inspect-M1-M3, search-probe-M6-M7, history-route-M8, save-M9, search-open-M10.
Checked: affected tests for M1 (4 pass), M9 (30 pass with residentContentWrite), M10 (7 pass); lint and fmt on the M1 and M9 files.
NOT run since these changes: lint for WorkspaceEntries.ts and residentContentWrite.test.ts, typecheck, strict boundary check,
WorkspaceEntries.test.ts, searchWorkerProxy.test.ts, workspaceEntriesRefresh.test.ts. M9 and M10 have not been challenged by another agent.
Next step per item:

- Item 4: none. Behaviour to mention in the PR: omission counts in a folder listing now cover only the files that were checked.
- Item 3: cliConnection.ts read in full, no finding. Run the checks listed above for M9 and M10.
- Item 2: open suspicion, UNPROVEN: supervisor.ts:868 `slot.failures` only grows, so after six faults over a server's lifetime every
  later fault costs that slot a 30 s cooldown while an open waits only 10 s. To test: 8 projects (both slots full), kill slot 0's worker
  six times with healthy gaps, time each recovery. The script for it was not written.
  Also not done: crash during a content search on an already open index, and git child processes left after a crash mid-grep.
- Item 1 (query plans on a migrated database with 2,000 threads and 200,000 messages): build it in scratch, then EXPLAIN QUERY PLAN and
  timing for sourceExport.ts, controlStore.ts, and reads.ts/replica.ts only where PRs #2090 and #2100 do not change them.
  Rejected so far: leaked processes or timers after crash, freeze and shutdown (none seen); unbounded in-flight search (10 s / 31 s).
  Security findings: none. Scratch that can be deleted later: mirror/bigrepo, mirror/bigrepo2, mirror/git-new.
