# Hardening status: group jones-code-remote (PAUSED, UNFINISHED)

Paused by M Jones a second time on 2026-12-25 at about 08:37 UTC, until further notice. The first pause was at about 08:01; work ran again only from about 08:32 to 08:37.

## Changed since the first pause

This section is newer than the rest of the page and wins where they disagree.

- **Fixed:** still nothing. No pull request, and no product code changed.
- **Base:** the four agent worktrees moved to `main` at `8f3a892bc4`. This branch still starts from `5470b56eb5`.
- **A-G1 is now proven by agent A (high).** The server fails to start when a thread moved to another computer while a linked task was open, and that task then asks a question. The refused notice is saved under a fixed ID, so every later start fails too. #2105 does not change the two files involved.
  - Evidence: `evidence/a/zzA_G1.test.ts.txt`, for `apps/server/src/orchestration-v2/`. A's log says 2 failed and 1 control passed. The saved file has five cases, so A was still extending it. No second agent has checked it.
  - A fix may be possible in `serverRuntimeStartup.ts`, which no open pull request changes. `ObservationHooks.ts` belongs to #1988.
- **New, needs a write-up: the laptop's background download switch can turn itself back on.** Turning it off while a replaced download is being recorded lost the Off choice in 40 of 40 runs. Evidence: `evidence/d/zzdoff.test.ts.txt` and `off.out`. Likely place: `backgroundPreparation.ts`, where two saves overlap.
- **Dropped by agent D:** both suspicions about a remote desktop update blocking the next one. The reasons are at the end of its report.
- **Report only:** A-I1 and A-F1 need files that open pull requests change. Whether #2105 already fixes them is not settled; if it does, drop them.
- **Cross-check:** agent C had started on D's findings but saved no verdict, so every finding still lacks its second check.

New rules from the overseer:

- Leave any file an open pull request touches to that pull request. `tooling/open-pr-files.txt` lists them all.
- Check every fault against the head of #2105 as well as `main`. #2105 does not change any file the planned fixes need.
- Leave three topics to other groups: reuse of server test results in CI, search-worker records that stop the server from starting, and Workstreams that stop updating after a failed read.
- Database steps 206 to 211 are taken.
- `main` still fails the web test-file limit until #2107 merges. Leave that failure alone.

Where each agent was stopped:

| Agent | Doing                                                                                                                                                                                                                               |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | Extending the G1 test. Next: C2 without `Forwarding.ts`, then C5, C6, C3, C7, C8 and the unread files.                                                                                                                              |
| B     | Reading launcher backup and restore. Testing whether a sign-in during the update snapshot can damage the copy: only the control run finished and it was fine, so this is unproven (`evidence/b/zzb-launcher.patch.txt` and `.out`). |
| C     | Re-running D's proofs. Nothing decided.                                                                                                                                                                                             |
| D     | Reading the server side of remote updates. `hashcost.mjs` measures start-up hashing; no result was saved.                                                                                                                           |

On resume, start with step 1 under "Next steps on resume".

- **Branch:** `cloud/harden-20261225-jones-code-remote-paused`, from `main` at `5470b56eb5`.
- **Fixed so far:** nothing. No product code has changed, on any branch.
- **Pull requests opened:** none. This branch only stores status and evidence. Never merge it.
- **Where the work stood:** in the first of up to five sweeps. That sweep finds and proves problems; it does not fix them.
- **Focus:** several computers, updates and connections.

## State at the first pause

Everything behind this page is in [`hardening-paused/jones-code-remote/`](hardening-paused/jones-code-remote/): full reports, repro tests, scripts and the shared brief.

## Findings with proof

15 problems have a test or script that shows them on `main`. **None has had the required check yet**, where a different agent tries to disprove it before a fix. The letter in each ID is the agent that found it.

| ID   | Severity    | What goes wrong for a person                                                                                                                                         | Where                                                                                                                                                               | Evidence                                                                |
| ---- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| C-F1 | High        | On a Mac server, a downloaded update that is dropped or replaced before install keeps its slot. After two, every later download is refused. Old builds also stay.    | `apps/server/src/jones/cloud/stageStorage.ts:259-267`, `runtimeStagingRetention.ts:226-236` and `:437`                                                              | `evidence/c/release-stage.mts.txt`, `retention.mts.txt`                 |
| D-P3 | High        | Quitting the laptop app, a crash or a power loss while an update is unpacked makes every later laptop update fail. Nothing in the app repairs it.                    | `apps/desktop/src/jones/updates/jonesStagingWorker.ts` about line 41, `stagingWorkerClient.ts` `terminate()`, `jonesMacStaging.ts` `requireNoIncompleteMacAttempts` | `evidence/d/quitcut.mjs.txt`, `zzdjobs.test.ts.txt`, `jobs.out`         |
| A-I1 | Medium-high | A request from a linked computer stays "dispatching" until the receiver restarts, if the caller disconnects at the wrong moment. The sender never learns the result. | `apps/server/src/jones/remoteAdmissionIntegration/RemoteAdmissionIntake.ts` about 505-616                                                                           | `evidence/a/zzA_I1.test.ts.txt`                                         |
| C-F2 | Medium-high | The service launcher stops updating itself for good once its build differs from the server build that an update replaced.                                            | `apps/server/src/serviceLauncher.ts:3324-3334`                                                                                                                      | `evidence/c/handoff-repro.test.ts.txt`                                  |
| A-C2 | Medium      | Starting a thread on a linked computer that clearly refused it stays "unconfirmed" and is asked about forever.                                                       | `apps/server/src/jones/remoteAdmissionOrigin/OriginStore.ts:21-26`, `peerTransport/Forwarding.ts` about 749-765, `OriginCoordinator.ts:179-186`                     | `evidence/a/zzA_C2.test.ts.txt`                                         |
| A-F1 | Medium      | A follow-up that the linked computer clearly refused stays pending and blocks later follow-ups to that task.                                                         | `apps/server/src/jones/remoteDelegation/FollowUp.ts` about 621-640 and 214-294, `IntentStore.ts:562`                                                                | `evidence/a/zzA_C9.test.ts.txt`                                         |
| B-B1 | Medium      | A healthy server update is refused when its first start takes over 30 seconds. Upstream raised the same limit to 3 minutes.                                          | `apps/server/src/jones/updates/preparation/stageArtifact.ts:30`                                                                                                     | `evidence/b/zzb-slow.test.ts.txt`                                       |
| B-B2 | Medium      | After a certain failed update, a service whose check takes over 30 seconds stays down, and the log gives the wrong advice.                                           | `apps/server/src/serviceLauncher.ts:229` and `:4185-4214`                                                                                                           | `evidence/b/held-start.ts.txt`                                          |
| C-F3 | Medium      | On Macs the service launcher never hands over to a newer build.                                                                                                      | `apps/server/src/jones/cloud/launcherPointer.ts:412-414`                                                                                                            | `evidence/c/mac-handoff.mts.txt`                                        |
| D-P1 | Medium      | Laptop start waits for one Python run per old successful update. Calculated from measured parts: about 5 s at 20 updates, 36 s at 60.                                | `apps/desktop/src/jones/updates/JonesDesktopUpdatesCore.ts:2119` and `:2621`                                                                                        | `evidence/d/bench.out`, `pystart.sh.txt`, `zzdbench-helper.test.ts.txt` |
| D-P2 | Medium      | A disk that fills during one write blocks laptop updates for good, even after space is freed.                                                                        | `apps/desktop/src/jones/updates/jonesMacStagingChecks.ts:74`                                                                                                        | `evidence/d/enospc.mjs.txt`, `zzdleft.test.ts.txt`, `left.out`          |
| D-P4 | Medium      | One interrupted laptop download stops the removal of every old download, which later pauses replacing downloads.                                                     | `apps/desktop/src/jones/updates/stagingJobs.ts:1227-1240`                                                                                                           | `evidence/d/zzdjobs.test.ts.txt`, `jobs.out`                            |
| C-F4 | Medium-low  | A system service adopted with `--launcher-pointer` can't report its status, although it is healthy.                                                                  | `apps/server/src/jones/hostService/systemBootService.ts:199` and `:280-287`                                                                                         | `evidence/c/system-status-repro.test.ts.txt`                            |
| C-F5 | Low         | After the Tailscale Serve port is changed, the old address stays reachable and no Jones command removes it.                                                          | `apps/server/src/jones/hostService/HostService.ts:762`, `:811`, `:862-871`                                                                                          | `evidence/c/serve-port-repro.test.ts.txt`                               |
| C-F6 | Low (speed) | Some service commands re-check the whole installed build each time: 1.5 to 1.9 s on a made-up 300 MiB build, about 0.2 s with a recorded check.                      | `apps/server/src/cloud/bootService.ts:1103-1114`                                                                                                                    | `evidence/c/status-hash.mts.txt`                                        |

What was re-checked by the lead:

- **C-F1:** both scripts were run again. Plain Node frees all slots. Electron 44.13.3 on Linux refuses the third download and removes no old builds.
- **C-F2:** the comparison was confirmed by reading the code. The repro test was not run again.
- **The other 13:** only the agent that found them has run the proof.

The reports hold the exact trigger, observed output, smallest fix and the existing test file for each regression test.

## Not proven yet

Do not fix these without proof. Details are in the reports.

- **A-G1, first on resume, high if true:** one bad saved question from a linked task might stop the whole server from starting. The startup step in `serverRuntimeStartup.ts:582` has no per-row protection, but no real way to reach the bad state has been shown.
- **A:** C2b (same endless polling after a lost reply), C5 (an accepted wait released as "not sent"), C6, C3, C7, C8.
- **B:** B3 (a power loss in a small window holds every later update), B4 (an interrupted install stays held until refreshed), B5 and B6 (repeated work), B7, B8, B9.
- **D:** two cases of a remote desktop update blocking the next one, and five low-severity suspicions.

## Half done

- **Sweep 1:** only agent C finished it. A, B and D stopped part way.
- **Proof for B3:** the third test in `zzb-slow.test.ts` passes but checks nothing. The fast control in the same file is weak too.
- **Fixes, cross-checks, later sweeps, pull requests:** not started.

## What each agent was doing

All agents ran at effort `xhigh`, as did the lead. All four have stopped. Each had its own local worktree with no commits.

| Agent | Area                                                                   | State when stopped                                                                                                                                                                 |
| ----- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | Remote work between computers, push relay                              | Unfinished. Looking for a real refusal that would prove G1. Relay, thread handoff and several admission files not reached.                                                         |
| B     | Server updates, fleet updates                                          | Unfinished. About to read launcher backup and restore (`serviceLauncher.ts` 440-2129) and `serviceProtocol.ts` from 400. Install doctor, closeout and migration files not reached. |
| C     | Installed service, runtime, legacy bootstrap, SSH, Tailscale, swap CLI | Finished sweep 1. Most of `LegacyBootstrapLaunch.ts` not read.                                                                                                                     |
| D     | Desktop app                                                            | Unfinished. About to look up when a remote desktop update is cancelled. Thread monitor, Superwhisper, Jarvis, device media, windows, IPC and scripts not reached.                  |
| Lead  | Setup, checks                                                          | Re-checking C's findings while A, B and D worked.                                                                                                                                  |

A, B and D also lost about 13 minutes to a usage limit early on, then continued.

## Next steps on resume

1. Fetch `main` and list open pull requests again. Both will have moved.
2. Let A, B and D finish sweep 1. A starts with G1.
3. Cross-check: C tries to disprove A and D's findings, D takes B's, and B takes C's.
4. Fix what survives, each with a regression test in an existing test file.
5. Sweep again until two sweeps in a row find nothing, or five in total.
6. Open at most four pull requests from fresh `cloud/harden-20261225-jones-code-remote-<topic>` branches off `main`. Likely groups:
   - Mac and laptop updates that get stuck: C-F1, D-P2, D-P4, D-P3 (letting a started job finish), D-P1.
   - Linked requests that never settle: A-I1, A-C2, A-F1, and G1 if proven.
   - Launcher and slow starts: B-B1, B-B2, C-F2, C-F4, C-F5.

## Decisions for M Jones

Nothing here blocks resuming.

- **D-P3:** letting a started job finish after a quit is a small fix, but it does not cover a crash or power loss. Releasing the leftover automatically would, but existing tests hold it on purpose.
- **B3:** the same kind of deliberate hold. It matters only if B3 is proven.
- **C-F3:** the fix would make Macs restart through launchd in this way for the first time. It needs a try on a real Mac.

## Facts for whoever resumes

- **Already failing on `main`:** `apps/web` has 414 Jones test files against a limit of 413, so the budget check fails. Open pull request #2098 fixes it.
- **No room for new test files:** `apps/server` is at 990 of 990. Desktop's test-to-code ratio is 1.40 of 1.41, about 350 more test lines.
- **Contested files:** `tooling/open-pr-overlap.txt` lists the open pull requests that really change each file in this focus, as of 07:30 UTC. #1970, #1988, #2053 and #2088 all change `FollowUp.ts`, so A-F1 may conflict.
- **Tools:** the repository needs Node 26.15.1 and pnpm 12.14.0. `README.md` still names Node `^24.13.1` and pnpm 11.10.0.
- **Not tested anywhere:** a real Mac, a real tailnet, two real linked computers, or a real full disk during an update.
- **Not run:** lint, typecheck and the existing test suites, because no code changed.

## Using the evidence files

- Files end in `.txt` so no test runner or linter picks them up. Remove that ending to use them.
- Copy a repro test into the folder its report names, run it, then delete the copy. They are throwaway and must not be merged as new test files.
- Some scripts name folders of the paused machine, such as `/home/user/wt/<letter>`. Change those paths first.
- Left out: a downloaded Electron 44.13.3 for Linux, needed by the C-F1 scripts, and `helper.py`, which `dump-helper.mjs` generates again.
- `tooling/` holds the shared brief, the shell setup and the lock that limits the machine to two heavy commands.
