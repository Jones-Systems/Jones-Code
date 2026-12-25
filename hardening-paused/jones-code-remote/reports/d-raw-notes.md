# Agent D, sweep 1: desktop app (WORKING NOTES, not final)

Effort: `echo "$CLAUDE_EFFORT"` -> `xhigh`. Worktree /home/user/wt/d at 5470b56eb5, clean.

## Candidates (status)

1. [unproven] writeJonesNativeFile leaves a partial file on ENOSPC/crash -> updates blocked for good
   (jonesMacStagingChecks.ts ~87; readers JonesDesktopUpdatesCore.ts ~2470 selection, ~2620 helper, ~1735 manifest)
2. [unmeasured] start with a downloaded update hashes DMG + zip before the first window
   (hydrateStage -> validateJonesStagedArtifact, packages/shared/src/jones/jonesActions.ts ~1364)
3. [unmeasured] #retireSuccessfulTransactions runs one Python process per old successful update before the
   first window, every start (JonesDesktopUpdatesCore.ts ~2640); every success stays protected in the warm chain
4. [low] installPlan client command history cap 1024 never pruned (coordinator.ts:1620)
5. [low] backgroundPreparation.ts concurrent persists can revert the Off switch

## Proven so far

### P1 (candidate 3) startup waits for one Python run per old successful update (JonesDesktopUpdatesCore.ts:2119 -> #retireSuccessfulTransactions 2621)

- Every success is chained by journal intent.expected.transactionId, so all prior successes answer refused/protected-recovery-parent forever
  (existing test "releases reserves across successful generations" asserts it). TS `continue`s: the runs do nothing, on every start, before startLocalBackend + first window (DesktopApp.ts:423).
- Measured (Linux 4 core, py3.13): interpreter+compile of 5,220-line helper 159 ms each; inspect-retirement median 17 ms @5, 98 ms @20, 442 ms @60, 1377 ms @120 chained updates.
  => total before first window: N=20 ~5 s, N=60 ~36 s, N=120 ~184 s. bench: reports/d/zzdbench (generated from jonesNativeHelperSource.test.ts), output reports/d/bench.out
- Smallest fix: run it inside #cleanUpInstalls (already 60 s after start, already yields to an install). Existing test JonesDesktopUpdates.test.ts:1709 already calls configure() then cleanUpInstalls().

### P2 (candidate 1) a full disk during a native updater write blocks in-app updates for good (jonesMacStagingChecks.ts:74 writeJonesNativeFile)

- open(final,"wx") then write; on ENOSPC the partial file stays, next try EEXIST. Real 64 KiB tmpfs: reports/d/enospc.mjs (unshare -m) ->
  "disk full: ENOSPC | left on disk: 4096 of 20000" then "space freed: EEXIST | left on disk: 4096 of 20000".
- Controller effects (reports/d/zzdleft.test.ts.txt, left.out): partial helper script -> every start blocked, message raw "EEXIST: file already exists, open '.../activate-v1-<sha>.py'";
  empty selection -> "The retained native stage could not be qualified; its files were preserved.", retry download -> "Download failed (artifact staging failed)" for ever.
- same pattern in jonesNativeStartup.ts:materializeHelper (contested by #1987/#2074) -> "embedded native helper differs; startup held" = app cannot start. None of 1979/1987/1992/2074 fix the writer.
- Fix: unlink our own file when write/sync fails; and in #helperPath replace a leftover that is a strict prefix of the expected source (name is content hash) atomically.
- Regression: JonesDesktopUpdates.test.ts (helper leftover) or jonesMacStaging.test.ts (writer).

### P3 HIGH: quitting (or losing power) while the laptop is unpacking an update stops all later laptop updates, with no remedy in the product

- apps/desktop/src/jones/updates/jonesStagingWorker.ts:41 `disconnect -> process.exit(1)`; stagingWorkerClient.ts terminate() returns at once for admitted jobs, so a normal quit leaves
  apps/attempts/stage-*/<handle>/{mount,partial app} with no completion.json (no finally runs, hdiutil mount left attached).
- jonesMacStaging.ts:180 requireNoIncompleteMacAttempts then refuses EVERY later candidate: reports/d/zzdjobs.test.ts.txt + jobs.out:
  "next update: An incomplete or unknown Mac stage needs exact cleanup before preparing another app. <- Unindexed Mac stage attempt."; person sees "Download failed (artifact staging failed). Check for builds and retry".
- plan-managed download: coordinator.ts:838-857 keeps the op held/"copy-unconfirmed" after restart even with worker proved absent -> preparationHeld true, dismiss refused, download/install refused (existing test JonesDesktopUpdates.test.ts:3700-3740 asserts it). Desktop has no "Recover cleanup" (server only).
- existing tests assert the hold itself, so releasing it = decision for lead/owner. Small preventive step: let an admitted job finish after disconnect.

### P4 MEDIUM: an interrupted download stops removal of every old laptop download (stagingJobs.ts:1227-1240 discoverCleanup)

- artifacts/attempts/stage-*/ of a cut download has no completion.json; discoverCleanup reads completion.json of EVERY attempt -> ENOENT -> reclaim of any handle rejects for good.
- jobs.out: "rejected: ENOENT ... completion.json" twice, "old payload still on disk: true", "without the leftover: reclaimed".
- effect: each replaced/installed download (dmg + zip + app) stays; after 2, background preparation says "2 replaced downloads could not be removed, so replacing the download is paused."
- fix: skip an attempt with no completion.json that does not hold this handle. Existing 'missing-completion' test (target's own attempt) stays held.
