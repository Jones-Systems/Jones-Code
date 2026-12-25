# Agent C, sweep 1: installed service and how computers are reached

- Effort: `xhigh` (from `echo "$CLAUDE_EFFORT"`).
- Base: `/home/user/wt/c` at `5470b56eb5` (= origin/main). No product code changed, worktree clean, no lint/typecheck/boundary run.
- 6 findings: 1 high, 1 medium-high, 1 medium, 1 medium-low, 2 low. No SECURITY finding, no OWNER DECISION.
- All six were re-run at the end of this sweep and still reproduce.
- Open PRs: I compared the changed files of 42 locally fetched PR heads with the files below; none touches them. #1459 (external requests backend) has no local merge base, so it was not compared.
- Not verified anywhere: behaviour on a real Mac, a real tailnet, or a real system-unit host. F1 was run in the real Electron 44.13.3 for Linux, not on macOS.

Proof files are under `/tmp/claude-0/s/993544269527/scratchpad/reports/c/`, written `R/` below. Every command needs the `env.sh` prelude first. Test files: copy to the named path, run from `apps/server`, then delete the copy.

## F1 (high on Mac hosts): a Mac server never frees update slots or removes old builds

- Where: `apps/server/src/jones/cloud/stageStorage.ts:259-267` (`releaseStageStorage`) and `apps/server/src/jones/cloud/runtimeStagingRetention.ts:226-236` (`buildBytes`, called at 358) and `:437` (`removeRetiredBuilds`).
- Cause: a Mac server, its launcher and its preparation worker run inside Electron (`apps/server/src/jones/cloud/qualifiedDarwinRuntime.ts:22-23`). Electron's `node:fs` shows `app.asar` as a folder on another device. These three walks and deletes use that patched `node:fs/promises`; the device check then says "foreign storage" and the delete fails. Other code in the same folder already uses `bundleFileSystem()` (`qualifiedRuntime.ts:23`) for this reason.
- Trigger: a Mac host downloads an update that is replaced by a newer one, or dropped, before it is installed. An installed download is fine, because its payload has already moved out of the slot (`jones/updates/preparation/sweep.ts`, `releaseStageStorage` at 226). `apps/server/src/jones/updates/service.ts:1198` uses private storage whenever the launcher offers it, with no Mac exception, and the launcher always offers it (`serviceLauncher.ts:2993, 3257`).
- Effect: each such download holds its slot for good. After two, every later server update download is refused with "Both server update slots are in use, so new downloads are paused until one is free." The bytes stay too. Separately, old Mac builds are marked "unrecognized" and never removed, even with cleanup turned on.
- Proof (same script, plain Node vs Electron):
  - `heavy node R/asar/release-stage.mts`: slots 1, 2 and 3 reserved and released.
  - `ELECTRON_RUN_AS_NODE=1 heavy R/electron/dist/electron R/asar/release-stage.mts`: slots 1 and 2 `release FAILED: Server update payload contains foreign storage. Cleanup is held.`, then `download 3: REFUSED: Both server update slots are in use...`.
  - `R/asar/retention.mts`: Node removes both unused builds and the condemned one. Electron leaves all 5 versions, delete step `{"removed":[],"failed":["0.1.0-preview.20261009.100.1"]}`.
- Smallest fix: use `bundleFileSystem().promises` for the walk and the `rm` in both files.
- Regression test: `apps/desktop/src/jones/updates/asarScratchRemoval.test.ts` (already runs real Electron). Desktop's test-to-code ratio is at 1.40 of 1.41, so keep it very short.

## F2 (medium-high): the automatic launcher handoff fails for good once the launcher is not the build the update replaced

- Where: `apps/server/src/serviceLauncher.ts:3324-3334` (`#handleLauncherHandoff`). This file may belong to the updates agent; please route it.
- Cause: `retained` is the launcher's build, but it is compared with `binding.activeSourceSha`, the source of the previous server. They match only when launcher and previous server were the same build.
- Trigger: a host set up with `jones host adopt --launcher-pointer` whose launcher build differs from its server build, or any such host that missed one handoff (three failed starts, or another update installed before a quiet moment). Every later update then fails the same check.
- Effect: the launcher is never refreshed again, which is the only purpose of `--launcher-pointer`. The log says "Automatic launcher handoff refused changed or unverifiable runtime bytes" although nothing changed. `docs/internals/launcher-handoff.md` states no such requirement.
- Proof: `R/handoff-repro.test.ts.txt` as `apps/server/src/jones/cloud/zzCRepro.test.ts`, `heavy vp test run src/jones/cloud/zzCRepro.test.ts -t "C-REPRO"`.
  - Control, launcher .100 and active .100: `exit 75 outcome none pending ...101.1` (handed off).
  - Launcher .98, active .100: `exit 0 outcome unavailable pending undefined`, test fails.
- Smallest fix: compare the source only when `pointer.currentVersion === update.qualified.binding.activeVersion`. The launcher build is still fully hashed against its own receipt just above.
- Regression test: `apps/server/src/jones/cloud/qualifiedLauncher.test.ts`, beside "hands off a committed qualified child...".

## F3 (medium, Mac): the launcher handoff never happens between two Mac app builds

- Where: `apps/server/src/jones/cloud/launcherPointer.ts:412-414` with `executableDigest`.
- Cause: "same launcher?" is decided from the `t3` file alone. On a Mac `t3` is a generated wrapper script that is identical in every build; the launcher code is in `app.asar`.
- Trigger: a Mac host adopted with `--launcher-pointer`, any update between Mac app builds.
- Effect: the request returns `undefined`, the launcher answers "unavailable", and old launcher code keeps running.
- Proof: `heavy node R/asar/mac-handoff.mts` prints `linux-executable -> requested` and `mac-app-wrapper -> undefined (the launcher answers 'unavailable')`.
- Smallest fix: for a runtime holding `Jones Code.app`, include its `app.asar` (read through `bundleFileSystem()`) in the digest. Linux digests stay the same, and no Mac handoff receipts can exist yet.
- Regression test: `apps/server/src/jones/cloud/launcherPointer.test.ts` (already imports `darwinRuntimeWrapper`).
- Order: a real restart through launchd then happens for the first time on Macs. That part needs a Mac to verify, so treat F3 as riskier to ship than the others. Fix F2 first, since F2 also blocks Macs.

## F4 (medium-low): a system service adopted with `--launcher-pointer` can never report its status

- Where: `apps/server/src/jones/hostService/systemBootService.ts:199` (expected path) and `:280-287` (check).
- Cause: the check always expects `runtime/versions/<version>/t3`, but with the pointer the unit runs `runtime/launcher/t3-launcher` (`systemServiceControl.ts:377`).
- Trigger: `jones host adopt-system --launcher-pointer`.
- Effect: `t3 service status`, `up`, `connect`, `doctor` and `jones host status` cannot read a healthy service. The status read fails with "cannot validate its status through user-service commands. An external administrator must perform that operation".
- Proof: `R/system-status-repro.test.ts.txt` as `apps/server/src/jones/hostService/zzCRepro.test.ts`, `heavy vp test run src/jones/hostService/zzCRepro.test.ts`: `1 failed | 26 passed (27)`, that error raised at `systemBootService.ts:287`.
- Smallest fix: when the recorded plan has `launcherPointer`, expect `runtime/launcher/t3-launcher`.
- Regression test: `apps/server/src/jones/hostService/systemBootService.test.ts`.

## F5 (low): changing the Tailscale Serve port leaves the old route with no Jones command to remove it

- Where: `apps/server/src/jones/hostService/HostService.ts:762` (checks only the new port), `:811` (overwrites the saved claim), `:862-871` (`route-remove` knows only the saved claim).
- Trigger: `jones host setup` with Serve port 8443, then again with another Serve port.
- Effect: the old address keeps being served on the tailnet. `status` and `route-remove` both say "absent".
- Proof: `R/serve-port-repro.test.ts.txt` as `apps/server/src/jones/hostService/zzCRepro.test.ts`, `-t "C-REPRO"`: 1 failed. State printed when I first ran it: `setup: installed | status serve: absent | route-remove: absent | off calls: 0` while 8443 is still served.
- Smallest fix: in setup, when the saved Serve port differs and its mapping is still exactly ours, stop and ask for `jones host route-remove` first.
- Regression test: `apps/server/src/jones/hostService/HostService.test.ts`.

## F6 (low, speed): service commands on pointer hosts re-hash the whole runtime every time

- Where: `apps/server/src/cloud/bootService.ts:1103-1114`, while building the BootService layer. Affects user-service hosts adopted with `--launcher-pointer`; adopted system units return earlier.
- Effect: `service status`, `jones host status`, `doctor`, `up` and `connect` each hash the current build, and the pending one if there is one.
- Measured with `heavy node R/asar/status-hash.mts 300` on a synthetic 300 MiB build plus 3,000 small files, warm disk cache: full check 1870, 1963 and 1543 ms; with a recorded check (`mode: "receipt"`) 189, 220 and 210 ms. 300 MiB is my assumption; I did not measure a real build. This is the function alone, not a whole command.
- Smallest fix: pass `{ mode: "receipt", retainVerification: false }`, which still does the full hash when no matching record exists. This relaxes a check that also runs before `service install`, so keep the full check there. Fix only if there is room.
- Regression test: `apps/server/src/cloud/bootService.test.ts`.

## Suggested order

F1, then F4, F2, F5. F3 after F2. F6 optional. F1 stands alone; F2, F3 and F4 are one theme ("hosts using the launcher pointer").

## What I read

**Closely**

- `packages/tailscale/src/jones/serveOwnership.ts`; `packages/ssh/src/jones/{hostRuntime,persistentRemoteLifecycle}.ts`; the Jones diffs of `packages/ssh/src/{command,tunnel}.ts` and `tailscale.ts`.
- `apps/server/src/jones/hostService`: all the non-test sources.
- `apps/server/src/jones/cloud`: qualifiedRuntime, launcherPointer, launcherHandoffProcesses, launcherCapability, runtimeBuildConsumers, runtimeStagingRetention, stageStorage, serviceLog, qualifiedStartup, qualifiedTrialEvidence, qualifiedArchive, qualifiedCommitAttempt, connectProbeEvidence, stoppedServerOwnership, connectorReadiness, capturedProcess, ownedScratch, servicePreflightResult, shutdownBudget, qualifiedDarwinRuntime, qualifiedRollback.
- Jones diffs of `cloud/{bootService,pinnedRuntime,ManagedEndpointRuntime,ConnectReachability,serviceProtection}.ts` and `cli/{service,uninstall,servicePreflight}.ts`.
- `legacyBootstrap/{TerminalCleanupWorker,Integrity,Transaction}.ts`; `apps/server-swap-cli/{build.cjs,prepare.cjs,host-process.mjs}`.

**Skimmed or partly**

- `qualifiedBackup.ts` (one pass), `legacyBootstrap/Storage.ts` (one pass), `Decision.ts` (first 200 of 336 lines), `serviceLauncher.ts` (handoff, start and settlement parts only), `jones/updates/preparation/*`, #1969's `files.cjs` diff, #1979's and #2072's diffs in my files.

**Not reached**

- `legacyBootstrap/LegacyBootstrapLaunch.ts` (only a few ranges of 2,582 lines), `RecordedMetadata.ts`, `RetainedRecords.ts`, `StorageSchema.ts`.
- `desktopServe.ts`; the `cloud/servicePreflight.ts` change (covered by #2048, whose content I did not review); the rest of #1969.
- Cost of the per-file flush while unpacking a Linux archive: not measured, so not reported.

## Checked and rejected

- SSH reconnect starting a second server: Jones-branded desktops use the host's own runtime (`apps/desktop/src/ssh/DesktopSshEnvironment.ts:97`), and that attach script only looks for a running server and never starts one. The one exception is a development build given its own server script.
- Remote host with another architecture or build: the attach script runs the host's own installed runtime, not a client-chosen one.
- SSH attach retries overrunning the launch timeout: from the script's own waits, 6 tries stay well below 90 s (by reading, not timed).
- `releaseServeRoot` / `releaseServeMapping` removing someone else's Serve entry: both re-read and need an exact match.
- `acquireServeMapping` losing a mapping it made: no production caller.
- Setup with a new loopback port and the same Serve port: refused as conflicting; `route-remove` still works.
- Setup interrupted between saving the config and starting the service: a second run finishes it.
- Service log rotation losing, doubling or growing without limit: one writer, bounded buffer and archives.
- Stage storage crash between receipt and rename, and retention crash between move and delete: both recover (outside Electron, see F1).
- Extra files in `jones-update-operations` blocking retention: only the two expected names are written there.
- Adoption drop-in ordering differing from systemd: the check of the effective launcher catches it.
- `systemAdoption`, `systemServiceControl.pl`, `privateSetupCompatibility`, `hostService/legacyBootstrap`: one-time paths tied to one exact old build that refuse on doubt; no reachable defect found.
- Launcher pointer setup interrupted halfway: leaves an unreadable pointer folder, but needs a crash during a one-time manual step, and the code documents it as left visible on purpose.
- "Another launcher handoff is unsettled" stopping the launcher: needs a crash between two adjacent disk writes and then a different update before the next quiet moment. Not reproduced.
- `ps` probe on macOS losing `PATH`: `processRunner` extends the environment, it does not replace it (`processRunner.ts:308`).
- `reserveStageStorage`, the runtime lock, and archive unpacking (truncated, path escape, symlinks, several roots): sound on reading.
- Half-removed pinned runtime blocking a reinstall: not reachable in normal use.
- `launchctl bootout --wait`: upstream uses the same flag; not verified on a Mac.
- server-swap `build.cjs`, `prepare.cjs`, `host-process.mjs`: no defect found; #1969's new `moves.cjs` is picked up by the bundler automatically.
