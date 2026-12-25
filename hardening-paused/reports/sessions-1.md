# sessions, sweep 1 (PAUSED on the owner's order, 2026-12-25; not finished)

`echo "$CLAUDE_EFFORT"` -> xhigh

## Findings

### S1 (medium) Stop during session registration leaves a live, unwatched provider process that swallows every later turn

- Where: `apps/server/src/orchestration-v2/ProviderSessionManager.ts:8016-8036` (`sessionStatus.withLock(...)...pipe(..., Effect.uninterruptible)` before the `onError` release at 8063).
- Ownership: Jones change in a shared file (upstream publishes with one synchronous `Ref.update`; Jones added the `sessionStatus` lock and the uninterruptible wrapper, 659cff3fa / 5a8f21ef8).
- Trigger: the same provider session id is reopened while the previous release is still writing its stopped status or background-work records (both hold `sessionStatus`), and the start is interrupted (user Stop, `EffectWorker.ts:1883` `raceFirst(execution, cancellation)`) while the reopen waits for that lock. The wait is uninterruptible, so the entry is published, `opening.scope` is cleared, and only then the interruption lands, before the release handler, event pump and idle timer exist.
- Effect: the process is never closed (no idle timer, not even after 10x the idle timeout), and the next prompt reuses the session although nothing pumps its events: the turn stays "working" forever.
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/sessions/S1-stop-during-registration.test.ts` (run through `sessions/vt.sh scratchManager` with the mirror). Output on unchanged code: `open/close counts: 2 1`, `session still live after Stop: true`, `live after 10x the idle timeout: true closeCount 1`, `openCount after next prompt: 2 event delivered: false`.
- Fix (tried in the scratch copy): put only the publish step under `Effect.uninterruptible` inside `withLock`, so waiting for the lock stays interruptible and the existing `opening.scope` handler closes the scope. Output with fix: `open/close counts: 2 2`, `still live: false`, next prompt `openCount 3, event delivered: true`.
- Files: ProviderSessionManager.ts, ProviderSessionManager.test.ts (extend the "release status write in flight" test at 9627).
- PR overlap: #1950/#1978/#2089 touch the file but not these lines. Confidence: high on the defect, low-to-medium on frequency.

### S2 (low, performance) Every delegated-task start re-reads the parent's whole event stream once per earlier task Stop

- Where: `apps/server/src/jones/remoteDelegation/StopScope.ts:438-469` (`taskAdmittedBefore`), reached from `jones/provider/RecoveryStartParentStop.ts:167-186` (`includesOwnedChild`) by `EffectOutbox.allowsClaimedTaskStart` / `allowsClaimedRecoveryStart` / `allowsClaimedContinuationStart`, called from `jones/nativeCreation/NativeStartAdmission.ts:350-363` on each revalidation.
- Ownership: jones-owned. StopScope.ts and NativeStartAdmission.ts are outside my file list (lead to assign).
- Trigger: a delegated child starts while its parent has task-owned Stops still in the outbox (settled rows are kept 7 days). The first OR arm scans the parent's events by stream and runs json_extract; the second arm is a primary-key receipt lookup that answers the same question for normal tasks.
- Measured (synthetic 319 MB database, 203,520 events, parent 60k events, 20 earlier task Stops; median of 5): allowsClaimedTaskStart 248 ms, allowsClaimedRecoveryStart 187 ms, allowsClaimedContinuationStart 187 ms. With the two OR arms swapped (same logic): 35 ms, 2.0 ms, 2.4 ms. Cost grows with the number of Stops and the parent's length, so a parent with one or two Stops pays roughly a tenth of this. The database is synthetic; no real user data was measured.
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/sessions/S2-start-admission-bench.test.ts`, data from `sessions/populate.mjs`, change in `sessions/S2-swap.diff`.
- Fix: put the receipt EXISTS arm first. Confidence: high on the measurement, low on how often users hit it.
- Runs per start: `allowsClaimedTaskStart` runs once per native revalidation. One Codex start in the existing test `CodexInlineHandoffRejection` "rejoins a stopped conversation..." does 107-110 of them (`sessions/perstart.log`). Multiplying 248 ms by about 110 gives roughly 27 s for this worst synthetic case. That product is an ESTIMATE, not a measured start, so do not quote it as measured. If it holds, S2 is medium for affected parents, not low.
- By number of earlier Stops, WITH the swap only (`sessions/bench2.log`, median of 7): 0 Stops 4.0 ms, 1 Stop 6.0 ms, 3 Stops 8.8 ms, 20 Stops 35 ms; ordinary root thread 2.5-3.0 ms. The matching run on unchanged code was stopped by the pause, so there is NO before figure for 0, 1 or 3 Stops yet.
- PR overlap: StopScope.ts is in no open PR; #2101 touches NativeStartAdmission.ts, #2099 touches EffectOutbox.ts.

## Read so far, no defect proved

- providerSessionClosures.ts, StartAdmission, UnattendedStartAdmission, RetainedNativeLoads, StalledRetryEscalation,
  prePromptStartRetry, startFailureDiagnostics/Message, stopBudgets, CapturedRuntimeStop, claudeSilenceWatch,
  claudeQueryExitObserver, claudeHistoryWorkerLaunch, silenceSleepGuard, silenceContinuation/, claudeRetirement/,
  observations/, diagnosticLogging/, EventNdjsonLogger.ts, codex/{CodexStartup,CodexRetirement,CodexCapturedLifetime,
  CodexUndecodableLifecycle,CodexTurnSilence}.ts

## Leads still to check (unproved)

- Retry stall watch (ProviderSessionManager.ts 6076-6098, upstream-owned) has no sleep guard; not reproduced.
- Dropped after checking: Codex producer opened but interrupted before its finalizer (CodexAdapter 3252-3626): every step after the spawn is synchronous, so only a scheduler yield could open that window. RetainedNativeLoads mismatch: the retired runtime is documented as unusable for that thread anyway.
- CodexTurnSilence.ts: threads map evicts by insertion order at 1024, not by last use; an evicted live thread loses openWork.

## CANDIDATE S3 (not a finding yet): one provider start repeats its admission check about 35 times

- Where: `apps/server/src/orchestration-v2/ProviderTurnStartService.ts:1813-1961` (`assertAdmission`), which calls the native revalidation at its start (1816) and again at its end (1957). Outside my file list; #2089 touches this file.
- Measured on an almost empty test database, shared and loaded machine, one test with two starts: 35 and 34 `assertAdmission` calls, 110 and 107 native revalidations, 3,024 and 2,971 SQL statements, 222 and 217 BEGINs. In the timing run the checks took 347 of 510 ms and 340 of 410 ms between the first and last check. SQLite itself took about 145-149 ms per start.
- Logs: `sessions/perstart.log`, `sessions/adm.log`, `sessions/chain.log` (which caller asks for each check; its counts are doubled for `assertAdmission` because each call revalidates twice).
- What this does not show: the timings include my tracing overhead; only a fake Codex was used; nothing was measured on a large database or real hardware; no fix was tried. Only 3-4 of the ~35 checks start within 0.35 ms of the previous one ending, so removing back-to-back repeats alone gains little.
- Idea, untested and not a recommendation yet: drop the first of the two native revalidations inside `assertAdmission`. Risk: both ends set `admissionRefusal`, so removing one can change which refusal is reported and how the start is settled. The repetition may be deliberate (a check before each external effect).

## Checked since the last save, no defect proved

- ClaudeAdapter silence watch arm/clear/fail/retire (8784-8900, 14137-14200) with claudeSilenceWatch.ts: read; a fired watch re-checks the active turn and its own start time. Read only, no test run.
- ProviderRuntimeRecoveryService.ts 380-760 read only: resends need the no-effect certificate (`certifiedUnsent`) and no recorded stop. The rest of the file is unread, so recovery double-start is NOT cleared.

## State at the pause

- Doing: rerunning the baseline (unchanged code) of `scratchBench2` for 0/1/3/20 Stops. An earlier attempt hit its 100 s limit; the rerun was stopped by me before any output.
- No repository file was edited: the worktree `/home/user/wt/sessions` is clean at 5470b56eb, so there is no patch to save. No commit, push or PR by me. The S1 fix and the S2 swap exist only in scratch (`sessions/mirror/.../ProviderSessionManager.ts`, `sessions/S2-swap.diff`, `sessions/swap.json`).
- Checks run: scratch reproductions and benches, plus existing test files under SQL capture (14 files, 339 tests passed) and the count run (exit code 0). The scratch tests log values rather than assert. No lint or typecheck was run.

## Still open, unproved

- Session-wide block of a Codex session when `nativeStartUnknown` / `lateStarts.blocked` / `handoffCompaction.blocked` is set: how existing threads recover.
- `waitForClaudeSilence` ignores a custom budget after a wake.
- Structures that may only grow: RetainedNativeLoads.admissions, providerRecoveryRetirement.observers, providerRecoveryPublication.retained, CodexLateStartRecovery.acceptedContexts, makeWriterPresence.issuedGenerations, CodexStartup.holdOwners, manager reservations.
- `CodexTurnSilence`: insertion-order eviction at 1024 threads; stringify+sha256 cost of `observeFrame` on large items.
- Follow-up after a stop budget expires; startup recovery sending a prompt twice or starting a second process.
- Retry stall watch without a sleep guard (ProviderSessionManager.ts 6076-6098, upstream-owned).

## Not covered

- CodexAdapter.ts: turn silence watch wiring (11727), sendCapacityTurn (12357), resumeNativeThread (13425), ensureThread/resumeThread (14214, 14326), unloadThread (15049), interruptTurn (15174), 17314-17812. ClaudeAdapter.ts startTurn (18283+) and the other silence-watch users. The rest of ProviderRuntimeRecoveryService.ts and the EffectWorker.ts recovery hooks.

## Next steps, in order, once resumed

1. From `sessions/mirror`, with `heavy.sh`: `vp test run --root $M --config $M/bench2.config.ts scratchBench2` without `SWAP` (baseline), allow several minutes for a slot; compare with the swapped figures in `sessions/bench2.log`, then settle S2's severity.
2. Measure one whole child start on the large database before and after the swap, replacing the 27 s estimate.
3. Decide S3: measure on the large database, then prove or drop it.
4. Work through the open leads and unread code above. `sessions/mirror/.../StopScope.ts` is now back to the unchanged source; the swap is applied by `SWAP=1`.
5. Have another agent try to disprove S1 and S2 before any fix, then write the real failing test for S1 in ProviderSessionManager.test.ts.
