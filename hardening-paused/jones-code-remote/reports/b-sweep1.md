# Agent B - sweep 1 - server updates - PAUSED BY OWNER ORDER, UNFINISHED

Effort: `xhigh` (from `echo "$CLAUDE_EFFORT"`). Worktree /home/user/wt/b, branch agent/b, HEAD 5470b56eb5.
No tracked file was changed, nothing was committed or pushed, no fix was started.
Untracked throwaway files left in the worktree (copies are in reports/b/, do not commit them):
apps/server/src/jones/updates/preparation/zzb-slow.test.ts and zzbKit.testkit.ts.
SECURITY items: none found. No typecheck, lint, boundary check or existing test suite was run.

## PROVEN

### B1 (medium) A healthy update is refused when its first start takes over 30 s

- Where: apps/server/src/jones/updates/preparation/stageArtifact.ts:30 `PREFLIGHT_TIMEOUT_MS = 30_000`, used at :155 (candidate preflight) and :200 (worker probe).
- Trigger: the downloaded build needs more than 30 s to answer `__service-preflight` or `--protocol`. The worker group runs at nice 19, so a busy or swapping host makes this more likely.
- Effect: the download fails with "startup-gate-unavailable: The candidate preflight response was incomplete." By reading only: the worker probe would instead say "The candidate cannot run its off-process update preparation worker", which blames the build.
- Why the limit is wrong: upstream da2d6ec2c8 (#28201, "remote updates no longer fail when the staged preflight is slow on a loaded host") moved the same check to 3 minutes. cloud/selfUpdate.ts:85 and cloud/servicePreflight.ts:45 say "cold start can take over a minute on a loaded, swapping host". The Jones copy stayed at 30 s.
- Proof: `cd /home/user/wt/b/apps/server && heavy vp test run src/jones/updates/preparation/zzb-slow.test.ts`. Observed: "candidate cold start 40s -> REFUSED: startup-gate-unavailable: The candidate preflight response was incomplete. (43s)"; 1 failed, 2 passed. The fake candidate is healthy and only sleeps 40 s. The 0 s control has no assertion and its log line was not shown by the reporter, so the control is weak; existing stage.test.ts covers the fast path.
- Smallest fix: use 3 minutes in stageArtifact.ts. The stage job deadline is 60 min and heartbeats are separate, so there is room.
- Regression test home: apps/server/src/jones/updates/preparation/stage.test.ts (needs a cheap way to avoid a 30 s wait).
- Not proven: how often this happens on a real host, and whether a retry reuses the download.

### B2 (medium) A held service stays down when its start check takes over 30 s

- Where: apps/server/src/serviceLauncher.ts:229 (30 s in runRuntimeServicePreflight), called by #heldRecoveryBlocker (:4185-4214), used at :3010-3026, then #idleWithRecoveryHeld (:4216).
- Trigger: the update record is `failed` with reason `intervening-writer` (another server wrote to the home after a trial), and the runtime takes over 30 s to answer when the service starts, for example on a slow boot.
- Effect: the server is not started. By reading, nothing retries until the service is restarted. The log says "Stop any other server for this home before retrying", which is wrong advice here because no other server exists.
- Proof: `cd /home/user/wt/b && . <scratchpad>/env.sh && node <scratchpad>/reports/b/held-start.ts 0`, then `40`. Observed: "runtime answers after 0s -> server started: true (0s watched)"; "runtime answers after 40s -> server started: false (60s watched)" with "Could not verify t3@... against the live database. Stop any other server for this home before retrying."
- Limits of the proof: hand-written state record and a fake runtime that only sleeps; watched for 60 s, one run each. Not yet checked by another agent.
- Smallest fix: a longer limit for this caller only. Install admission shares the function but is bounded by the 25 s exchange fence and 30 s client timeout, so leave that one.
- Regression test home: apps/server/src/jones/cloud/qualifiedLauncher.test.ts (existing held-restart cases near :2759).

## UNPROVEN

### B3 A stop in the worker spawn window holds every later update

- Where: preparation/lifecycle.ts:250-255 (`release()` returns `unknown`), preparation/supervisor.ts `runOnce` (stage refused while unreleasedJobs is not empty).
- Suspected trigger: power loss or SIGKILL after `launch.spawning()` is durable and before the worker identity is saved. Also `<id>.json.partial` left by a kill inside writeDurableJson.
- Suspected effect: downloads refused for good, with text telling the person to try again later. `recover-cleanup` appears to handle only macOS native effects with a known pid, so no command clears this.
- State: the third test in zzb-slow.test.ts exercises it and passed, but it has no assertions and its output was not shown, so it proves nothing yet.
- Intent: lifecycle.test.ts:125 asserts `unknown` for a missing identity, so failing closed is deliberate. OWNER DECISION if changed. The window is small, and PR #1979 edits this file.

### B4 Install interrupted before the launcher got it stays held until someone refreshes

- Where: apps/server/src/jones/updates/operations/operations.ts `reconcileInstall`, native `absent` branch.
- Suspected: after a restart the 60 s reconcile never asks the launcher (`resolveNativeHandoff`), which would answer `rejected`; only an explicit outcome refresh does. Not checked: whether the web client refreshes by itself (apps/web/src/jones/installStatus/actions.ts near 868, 1060, 1249), and whether tests document the hold.

### B5 Idle cost

- service.ts:1637-1653 with operations.ts: each minute runs reconcile, sweepIfNeeded, reconcile. Each pass reads every retained runtime/jones-operations receipt, which are never pruned. Not measured.

### B6 Launcher queue blocked by old-build cleanup

- serviceLauncher.ts `run()` and after commit: #reviewRuntimeBuilds runs inside the transition queue, so child messages could wait past the 30 s client timeout. Not measured. Partly agent C's area.

### B7 (low) Follower host stuck when its staged build is gone

- fleetUpdates/service.ts:1625-1634: an operation in phase `staged` whose selection no longer matches shows `prepare-blocked` on each pass and does not stage again until the laptop reports another build. I found no realistic way for the selection to disappear.

### B8 (low) Continuity snapshot not refreshed on a second try

- PlannedUpdateContinuity.ts `capture`: the same operation ID with the same binding returns early and keeps the older snapshot. A follower reuses its operation ID after a withdrawn install. Likely affects Work mode threads only.

### B9 (low) Clock moved back

- followerPolicy.ts `automaticActivationDecision`: a `lastAutomaticActivationAt` in the future blocks automatic updates until that time. PR #2004 edits this file.

## CHECKED ON READING AND REJECTED

Lost commit reply from the launcher; early exit of the active child after acceptance; settlement after accepted then restarted; removal of the recovery payload before the next update; recovery of a staged-selection replacement; stale selection pointers after a version change; selection file publish; fleet store replace (temp, fsync, rename, dir fsync); operation ledger ordering; supervisor cancel and reap; desktop install latch; worker deadline against parent deadline; handoffOutcome.ts never reopens admission without proof; progress and capability receipts are written beside and renamed.

## COVERAGE

- Read closely: jones/updates service.ts, JonesUpdater.ts, operations/_, stagedSelection.ts, stageRevocation.ts, launcherOperation.ts (most), handoffOutcome.ts, UpdateAdmissionFence.ts, launcherHandoff.ts, followerPolicy.ts, hostWork.ts; preparation/_ except below; fleetUpdates/* (all source files); cloud/selfUpdate.ts, cloud/serviceLauncherClient.ts; serviceLauncher.ts 1-440, 2129-3280, 3370-4422.
- Skimmed: trialGate.ts, trialStartup.ts, progress.ts, checkRecord.ts, capabilityReceipt.ts, PlannedUpdateContinuity.ts, plannedContinuityPolicy.ts, plannedContinuityStartup.ts, updateContinuity/Runtime.ts (first 150 lines), installRecoveryCli.ts, installRecoveryClient.ts, recoverStagedSelection.ts (first 140), nativeEffectsRecovery.ts (first 330), serviceProtocol.ts 100-400.
- Not reached: serviceLauncher.ts 440-2129 (backup, clone, restore) and 3280-3370; serviceProtocol.ts from 400 (handling of an unreadable state record); servicePreflight.ts; cli/update.ts; diagnostics.ts, diagnosticsEvidence.ts; installDoctor*.ts; installCloseoutCli.ts; installCopies.ts; recoverQualifiedStage.ts; migration*.ts; native*.ts; qualification.ts, serverCapability.ts, sourceRelation.ts, workflowAdmission.ts, http.ts; responsivenessSource.ts and packaged* in preparation; scripts/jones/updates; the jonesActions download client (timeout, size, digest).

## WHERE I STOPPED

The corrected held-start.ts runs (background task b7g3log0l) finished by themselves during saving; they are B2's proof. I was about to read serviceProtocol.ts from 400 and serviceLauncher.ts from 440.

## NEXT STEPS

1. Have another agent try to disprove B1 and B2.
2. Give the 0 s control in zzb-slow.test.ts and the B3 case real assertions.
3. Settle B4 from the web client and operations.test.ts; measure B5 at 50 and 500 receipts.
4. Read the files listed as not reached, launcher backup and restore first.
5. Fix B1 and B2 after that check.

## held-start.ts OUTPUT (complete)

[service-launcher] Launcher 0.1.17 is supervising server 0.0.0-preview.20261002.100. Server updates do not replace the launcher; refresh it to the server's version with `t3 jones host adopt` (or the host's equivalent unit update) at the next planned restart.
[service-launcher] Old builds: all kept. No update record says which build the running one replaced.
runtime answers after 0s -> server started: true (0s watched)
[service-launcher] Qualified recovery remains held. Could not verify t3@0.0.0-preview.20261002.100 against the live database. Stop any other server for this home before retrying.
[service-launcher] Old builds: all kept. No update record says which build the running one replaced.
runtime answers after 40s -> server started: false (60s watched)
