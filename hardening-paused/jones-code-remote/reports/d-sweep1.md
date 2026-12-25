# Agent D, sweep 1, desktop app (apps/desktop) - PAUSED, sweep unfinished

Effort: `echo "$CLAUDE_EFFORT"` returned `xhigh`.
Worktree /home/user/wt/d, branch agent/d, HEAD 5470b56eb5. No product code changed, nothing committed.
No finding here is marked SECURITY: none of them is exploitable by an outsider as far as I can tell.
Line numbers are for origin/main at the worktree HEAD. "~" means approximate.

## PROVEN

### P3 HIGH - Quitting, crashing or losing power while an update is unpacked stops all later laptop updates

- Where: apps/desktop/src/jones/updates/jonesStagingWorker.ts ~41 (`process.once("disconnect", ...)` exits 1 when not finished);
  stagingWorkerClient.ts `terminate()` returns at once for admitted jobs; jonesMacStaging.ts `requireNoIncompleteMacAttempts`;
  installPlan/coordinator.ts 838-857 for plan-managed downloads.
- Trigger: app quit (or crash, power loss) after the copy was admitted and before completion.json exists.
- Effect: apps/attempts/stage-*/<handle>/{mount,partial app} stays without completion.json, and every later candidate is refused.
  The person sees "Download failed (artifact staging failed). Check for builds and retry", and retrying never helps.
  For a plan, the operation stays held as copy-unconfirmed after restart even though the worker is proved gone; dismiss answers
  not-complete, download/install answer outstanding-operation. "Recover cleanup" exists only for servers.
- Proof: d/quitcut.mjs -> `worker exit { code: 1, signal: null, afterMs: 3016 }` (parent disconnected at 3000 ms), its child was left orphaned.
  d/zzdjobs.test.ts.txt -> d/jobs.out: "next update: An incomplete or unknown Mac stage needs exact cleanup before preparing another app. <- Unindexed Mac stage attempt."
- Smallest fix: (a) let an admitted job finish after disconnect (preventive, does not cover crash or power loss);
  (b) release only on positive proof (worker and group absent, nothing mounted, attempt older than machine boot).
  (b) needs a lead/owner decision: existing tests assert the hold on purpose (JonesDesktopUpdates.test.ts ~3700-3740,
  jonesMacStagingLifecycle.test.ts "preserves an attempt with unproved...", "holds foreign incomplete attempts...").
- Regression test home: jonesMacStagingLifecycle.test.ts or the staging worker client test.
- Not verified: real macOS hdiutil/mount behaviour.

### P1 MEDIUM (speed) - Startup waits for one Python run per old successful update

- Where: apps/desktop/src/jones/updates/JonesDesktopUpdatesCore.ts:2119 awaits `#retireSuccessfulTransactions` (2621) inside `configure()`,
  which app/DesktopApp.ts:423 awaits before `startLocalBackend` and the first window.
- Trigger: any start on a machine with earlier successful updates. Each prior success answers refused/protected-recovery-parent, so the runs achieve nothing.
- Measured (Linux, 4 cores, Python 3.13; synthetic chained updates; bench in d/bench.out, d/zzdbench-helper.test.ts.txt, d/pystart.sh):
  interpreter + compile + argparse 159.3 ms (bare python 19.3 ms); inspect median 16.8 ms at 5 updates, 98.1 at 20, 442.1 at 60, 1376.6 at 120.
  Calculated from those, not timed end to end: about 5 s at 20 updates, 36 s at 60, 184 s at 120 before the first window. Not measured on a Mac.
- Smallest fix: move the call into `#cleanUpInstalls` (already 60 s after start) and publish the "Older recovery data remains retained" message there.
- Regression test home: JonesDesktopUpdates.test.ts ~1709; after `configure()` the helper operations must be empty.

### P2 MEDIUM - A full disk during a native updater write blocks in-app updates for good

- Where: apps/desktop/src/jones/updates/jonesMacStagingChecks.ts:74 `writeJonesNativeFile` opens the final name with `wx` and leaves the partial file on failure.
  Callers: Core 1499, 1781, 1801, 2491, 2609, 3361, 3435, 3557; jonesMacStaging.ts:460. Same pattern in jonesNativeStartup.ts `materializeHelper` (open PRs #1987, #2074 touch that file).
- Trigger: ENOSPC (or crash) part way through the write.
- Effect: partial helper script -> every start blocked with raw "EEXIST: file already exists, open '.../activate-v1-<sha>.py'";
  empty selection -> "The retained native stage could not be qualified; its files were preserved." then "Download failed (artifact staging failed)..." every time.
- Proof: `unshare -m bash -c "mount -t tmpfs -o size=64k tmpfs $D/mnt && node $D/enospc.mjs <jonesMacStagingChecks.ts> $D/mnt"` ->
  "disk full: ENOSPC | left on disk: 4096 of 20000", then "space freed: EEXIST | left on disk: 4096 of 20000". Controller effects: d/zzdleft.test.ts.txt -> d/left.out.
- Smallest fix: unlink our own file when write or sync fails; in `#helperPath` (~2602) atomically replace a leftover that is a strict prefix of the expected source.
- Regression test home: JonesDesktopUpdates.test.ts or the jonesMacStaging test.

### P4 MEDIUM - One interrupted download stops removal of every old laptop download

- Where: apps/desktop/src/jones/updates/stagingJobs.ts:1227-1240 `discoverCleanup` reads completion.json of every attempt.
- Trigger: any attempt under artifacts/attempts/ without completion.json (a cut download).
- Effect: `reclaimJonesStagePayload` rejects for every handle; old dmg, zip and app stay on disk. After 2 unreclaimed, background preparation says
  "2 replaced downloads could not be removed, so replacing the download is paused."
- Proof: d/jobs.out: "rejected: ENOENT ... completion.json" twice, "old payload still on disk: true"; without the leftover: {"status":"reclaimed","bytes":568}.
- Smallest fix: skip an attempt that has no completion.json and does not contain this handle. The existing 'missing-completion' test (target's own attempt) must stay held.
- Regression test home: stagingJobs.test.ts.

## UNPROVEN (suspicions only; do not fix without proof)

- DesktopRemoteUpdates.ts Jones download path (~345-385): `downloadSelected` is not raced with cancellation and the result is stored as prepared without
  checking the cancellation signal, unlike the upstream install step below it. A cancelled download could stay "prepared" for 5 minutes and make another
  selection answer "A prepared desktop update is already in progress." I had not yet read when the server sends a cancel.
- DesktopRemoteUpdates.ts commit path: status "committing" has no expiry and only leaves on errorContext "install" or a failed result. If the Jones controller
  accepts installPrepared and then blocks without errorContext "install", later remote requests would be refused until app restart. Controller side not checked.
- DesktopRemoteUpdates.ts `cancelledBeforeStart` keeps the id of a cancel for an already finished request; tiny growth.
- backgroundPreparation.ts: concurrent `#persist` calls spread a stale `this.#record`; the Off switch or an unreclaimed handle could be reverted. Low.
- stagingJobs.ts cleanup marker pins `dev` numbers (`sameIdentity`), while jonesNativeHelperSource.ts:1682,1695,3807,3941 says macOS can renumber volumes
  between boots: an interrupted removal could be held forever. Low; the renumbering needs a Mac.
- Startup hashes the retained DMG and zip in full before the first window (`#hydrateStage` ~1530, packages/shared/src/jones/jonesActions.ts ~1364). Not measured. Low.
- installPlan/coordinator.ts:1620 client command history cap 1024 is never pruned; fill rate unknown. Low.

## CHECKED AND REJECTED

- Plan, dispositions, campaign and background-setting files: written atomically.
- `withUnmanagedTarget`: no deadlock. Laptop install reconciliation after a lost reply: complete.
- Staging worker slot is released only on proved exit. User Stop before admission ends the group and the job cleans its attempt.
- gh transport has timeouts (30 s API, 15 min download).
- DesktopBackendManager: no double start or double restart timer found; decisions after sleep only report.
- First start with a config failure not retried: upstream has the same code; the Jones-added cause needs no free port in 3773-65535.
- Open PRs #1979, #1987, #1992, #2074 do not fix P1-P4.

## COVERAGE

Read closely: installPlan/{coordinator,journal,store,ipc,cliControl}; packages/shared/src/jones/{installPlanStore,privateJournal,jonesActionsStage};
fleetUpdates/store; updates/{JonesDesktopUpdatesCore,jonesMacStagingChecks,jonesActivation,recoveryPreflight,jonesDesktopUpdatesService,desktopPreparationRuntime,
jonesQuitPreparation,backgroundPreparationPolicy,backgroundPreparation,stagingWorkerClient,stagingWorkerProtocol,jonesStagingWorker,stageSweep,installRetentionGc,
stagingJobs,jonesMacStaging from line 130,jonesNativePreparation,jonesNativeStartup}; app/DesktopApp; backendSupervision/_; backend/DesktopBackendManager 60-1573;
Jones diffs of DesktopBackendConfiguration, BackendPool, HomeOwner, LocalEnvironmentAuth.
Read once, not traced to callers: updates/DesktopRemoteUpdates.ts; Jones diffs of updates/DesktopUpdates, app/{DesktopConnectionCatalogStore,DesktopStartupRecovery,
DesktopLifecycle,DesktopUserData,DesktopEnvironment}, settings/DesktopAppSettings, preview/LoopbackTunnel; app/DesktopConnectionCompatibilityHintStore.
Skimmed: jonesNativeHelperSource retirement/retention functions; jonesPairedStateSource (200 of 370 lines); jonesActions.
Not reached: jones/{deviceMedia,uiVariations,threadMonitor,attentionPanel,focusDisplay,superwhisper,jarvis,backendAppNap}; jones/networkDiagnostics; jones/remedies;
jones/localSession; ipc/_; boot, main, preload; window/_; electron/ElectronWindow; pickerVerification_, updateIpcRegistration, updateBridge, ipcMethods;
packages/shared/src/jones/installPlanCloseout; packages/contracts/src/jones/fleetUpdates; apps/desktop/scripts; diffs of PRs #1995 and #2056.

## WHERE I STOPPED

I had just read DesktopRemoteUpdates.ts and was about to look up when the server sends a desktop update cancel, and what the Jones controller returns from
installPrepared, to prove or drop the first two UNPROVEN items. Those lookups did not run.

## NEXT STEPS

1. Finish those two lookups, then read the "Not reached" list, PR #1995 and #2056 diffs first for threadMonitor and rendererProfile.
2. Another agent should try to disprove P1-P4. 3. Lead decides P3 (a) or (b). 4. Fix P3(a), P4, P2, P1 with short cases in the named existing test files
   (about 350 net test lines are left in the desktop budget).

## FILES in /tmp/claude-0/s/993544269527/scratchpad/reports/d/

Finished: quitcut.mjs, enospc.mjs, zzdleft.test.ts.txt + left.out, zzdjobs.test.ts.txt + jobs.out, zzdbench-helper.test.ts.txt + bench.out, pystart.sh, pystart.py, dump-helper.mjs, helper.py.
The _.test.ts.txt files are throwaway evidence, not committable regression tests: copy into apps/desktop/src/jones/updates/ as zzd_.test.ts, run, delete.
Unfinished: none started for the UNPROVEN items. No regression tests for the fixes are written yet. working-notes-before-pause.md holds my older raw notes.
No lint, typecheck or boundary check was run.

## RESUME LOG (2026-12-25, worktree 8f3a892bc4; checked against pr/2105 too)

- DROPPED: DesktopRemoteUpdates cancelled Jones download stays prepared. The Jones server path (apps/server/src/jones/updates/service.ts:685) cancels only a token
  whose request already ended; the generic DesktopAppUpdate.run cancel never reaches the Jones download branch because a request without `action` is refused at once.
- DROPPED: "committing" never ends. Jones install() returns accepted:true only after the helper was spawned; if it then exits, #nativeActivationBlocked stays true
  until an app restart anyway, and a restart clears the prepared state. Every refusal returns accepted:false and is recorded as failed, which the next request may replace.
