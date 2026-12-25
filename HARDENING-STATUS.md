# Hardening status: group `jones-code-providers` (PAUSED)

Paused on 2026-12-25 by the owner. **Nothing on this branch is ready to merge.** No product code has been fixed, and no
pull request has been opened. The branch holds only this file and `hardening-paused/`, on top of `main` at `5470b56eb`.

- Branch: `cloud/harden-20261225-jones-code-providers-paused`
- Reports as the sub-agents wrote them: `hardening-paused/reports/`
- Proof scripts, trial patches and outputs: `hardening-paused/proofs/`. Scripts and tests end in `.txt` so that no test
  runner or linter picks them up. They contain absolute paths of the sandbox they ran in.
- Delete `HARDENING-STATUS.md` and `hardening-paused/` before any of this becomes a pull request.

## Second pause (2026-12-25, about 08:37 UTC)

Resumed for a few minutes, then paused again by the owner. The sub-agents were stopped before they saved anything new: no new
finding, no fix, no pull request. Only the plan changed. Where this section and the rest of the file differ, this section wins.

- **Pull requests checked again** against `main` at `dc0a3d765`, and against the combined pull request #2105. None of the findings we can
  still fix is fixed there. Files that another open pull request touches are left to it.
- **Still ours to fix**, in this order, one pull request each:
  1. PROC-P1, P2 and P3 in `apps/server/src/jones/serverCompute/`. The other agents confirmed that they are not working on this.
  2. PKG-P5 and P4 in `provider-pi`, `provider-muse` and `provider-opencode/src/server/v2`, only if a cross-check confirms them.
  3. PKG-P3 in `CursorAgentSdkProcessRunner.ts`, after a cross-check.
  4. PKG-P1 in `providerAutoUpdater.ts` after a cross-check, or A3 in `CodexFailoverAdmission.ts`.
- **Report only**, because the files are taken: S1, A1, A2, A4, A5, PKG-P6, and PKG-P5 for OpenCode 1 and the shared ACP adapter.
  S2 is also report-only, because its file is outside this group's focus.
- **Design agreed for item 1, not written yet:** contain the failed start in `ServerCompute.ts` with one log line naming the folder; treat a
  claim as stale when it has this process's own ID but this process never made it; return a slot to `empty` after a known
  never-started error, whether the launch returned no process ID or threw; reset the restart delay after real success. Do not clear
  leftover records automatically, because that is a decision for the owner.
- **S1:** the second version of the fix was rebuilt as a clean patch and run against the scratch test again, with the same result. The owner has
  both texts. The rest of that test file, lint and type checks were not run on it.
- **What each sub-agent had just been asked to do:** processes, write item 1, tests first; accounts, finish the PROC-P1 and P2 check, then check
  PKG-P3, PKG-P1 and PROC-P3; sessions, check PKG-P5 and P4, then finish its sweep; packages, settle PKG-P6, then finish its sweep.
- **Next step:** give the four sub-agents those same tasks again, from fresh branches off the current `main`.

## Where the work stands

| Step                             | State                                             |
| -------------------------------- | ------------------------------------------------- |
| Sweep 1, accounts and processes  | Finished                                          |
| Sweep 1, sessions and packages   | Unfinished                                        |
| Cross-check by a different agent | Started: 7 findings checked, mostly unfinished    |
| Fixes                            | None made. Some were tried in scratch copies only |
| Sweeps 2 to 5                    | Not started                                       |
| Pull requests                    | None                                              |

Effort value: `xhigh` for the lead and all four sub-agents. The account's usage limit cut sub-agents off several times;
each was resumed from its saved work until the pause.

## Findings

"Proved" means a failing test or a script that was run. "Cross-checked" means a second agent tried to disprove it.
IDs match the reports: `PROC` = processes-1.md, `PKG` = packages-1.md, `S` = sessions-1.md, `A` = accounts-1.md.

### High

**PROC-P1. Leftover search-worker records stop the whole server from starting.** Cross-checked: confirmed for routes a and b.

- Where: `apps/server/src/jones/serverCompute/journal.ts:172, 186-194, 219-220, 254`. `ServerCompute.ts:68-103` lets the
  failure escape while the server is being built.
- Route a: the server is killed while a search worker is starting (window about 270 ms per worker start). A real server
  started on files left by a real kill exits with code 1, on every start, until `<stateDir>/server-compute` is deleted.
- Route b: the recorded parent process ID is in use again. A server that gets the same ID after a restart, as in a
  container, refuses itself every time. If the ID now belongs to another user's process, the journal refusal is permanent.
- Route c (a dead worker that was not reaped yet): shown for the journal only, not with the full server. Not cross-checked.
- Trial fix: `proofs/accounts/trial-containment.patch`. The server starts, search is off, and one log line names the folder.
  The same 16 tests fail with and without it in this sandbox. Why they fail is not known yet.
- Trial fix for route b: `proofs/processes/ownpid.trial.patch`. All 18 journal tests pass.

**PROC-P2. One failed search-worker launch turns search off, then blocks the next server start.** Cross-checked: confirmed, and wider.

- Where: `processSlot.ts:249-253`, `supervisor.ts:646-669` and `1057-1073`, `journal.ts:219-220`.
- Trigger: the launch returns no process ID (program file missing, or open-file limit reached). The cross-check found that a
  launch that throws (for example `ETXTBSY`, the program file being rewritten) does the same.
- Effect: every later search is refused until restart. After a graceful shutdown the next start fails, as in PROC-P1.
- Fix idea, not tried: for known never-started errors, return the slot to `empty` and clear its record.

**PKG-P5. A thread whose provider session is gone can never run again** (every driver except Claude). Not cross-checked.

- Where: `ProviderTurnStartService.ts:4676-4700` starts a fresh session only when the adapter proves that nothing was
  applied. These adapters know the session is missing but do not say so: `provider-muse/src/server/adapter.ts:2019-2025,
  2389-2399`, `provider-opencode/src/server/v2/adapter.ts:5943-5993`, `provider-opencode/src/server/adapter.ts:4965-5001`,
  `provider-acp/src/server/adapter.ts:14761-14767`.
- Effect: every later message in that thread fails, although some messages tell the user to send again.
- Proof: `proofs/packages/p5-*.patch` and outputs. OpenCode 1 and Codex are by reading only.
- Fix idea, not tried: supply `unappliedSourceNativeId` for the exact not-found errors. Keep the gate.

**PKG-P4. A Pi thread can never run again after it moves to another checkout.** One case of PKG-P5. Not cross-checked.

- Where: `packages/provider-pi/src/server/adapter.ts:4270-4279`. Proof: `proofs/packages/p4-pi-moved.patch`. The adapter half is
  proved; the orchestrator half is by reading.

### Medium

**S1. Stop during session registration leaves a provider process that nobody watches.** Cross-checked: defect confirmed, first fix incomplete.

- Where: `apps/server/src/orchestration-v2/ProviderSessionManager.ts:8016-8036`.
- Effect: the process is never closed, and the next message in the thread stays "working" forever.
- The first proposed fix closes the process but skips one cleanup step. A second variant (B) in the cross-check cleaned up
  fully. Its detail is not on this public branch; the owner has it.

**A1. Reading an Auto-routed thread probes every account, every time, and twice for `contentEvidence` reads.** Cross-checked: confirmed.

- Where: `AccountRoutingControlService.ts:443-475`, called from `OrchestratorMcpService.ts:1835, 4450, 5404, 5493`.
- Measured with synthetic probes: 8 reads at once start 32 probes. The patch for the double read is written; a short shared
  cache is only an idea.

**PKG-P3. One silent Cursor run ends every other Cursor thread's run.** Not cross-checked.

- Where: `packages/provider-cursor/src/server/CursorAgentSdkProcessRunner.ts:1194-1204`. Proof: `p3-peer.patch`. How often a
  real run goes silent for 10 minutes is unknown.

**PKG-P1. Automatic provider updates can replace a tool that another server on the same machine is using.** Not cross-checked.

- Where: `apps/server/src/jones/provider/providerAutoUpdater.ts:60-73`, `apps/server/src/server.ts:1322-1324`. A test proves the
  missing check. No live session was shown to break.

**A4. "Exclude" or "burn" by instance name can act on the account that instance used before.** Cross-checked: confirmed but narrower.

- Where: `AccountRoutingControlService.ts:275-331`. It needs a changed login with no Auto launch since.
- **Do not use `proposed-a4.patch` as it is.** It also refuses legitimate edits when a probe fails.

**PROC-P3. A search worker's restart delay never resets**, so from the sixth crash on each one costs 30 s. Not cross-checked.

- Where: `supervisor.ts:868-871`. Proof: `backoff.mjs`.

### Low, or severity not settled

- **A2** (low to medium). A Claude instance with its own `HOME` is routed with the server user's settings.
  `ClaudeDriver.ts:175-177`. Cross-checked: confirmed. The user guide recommends `CLAUDE_CONFIG_DIR`, so this is off the usual path.
- **A3** (low to medium). Codex failover skips a healthy account whose monthly credits are spent.
  `CodexFailoverAdmission.ts:55-60`. Cross-checked: confirmed, no objection to the patch.
- **S2** (not settled). Starting a delegated task re-reads the parent's whole event history once per earlier Stop.
  `StopScope.ts:438-469`. Synthetic 319 MB database, 20 Stops: 248 ms per check, 35 ms with two conditions swapped. No "before"
  figure yet for 0, 1 or 3 Stops. The file is outside this group's focus.
- **A5** (low). A usage window without a reset time stays at 100% indefinitely. `packages/provider-core/src/server/usageLimits.ts:176-196`.
- **PROC-P4** (low). Idle search workers wake every 20 ms, about 1% of a core each. `guardian.ts:68-71`.
- **PROC-P5** (low, not reachable today). Process placement refuses workloads when the server runs at nice above 0. `placement.c:224`.
- **PKG-P2** (low, upstream code). A Codex request made outside its client's scope never settles once that scope closes.

### Not proved

- **PKG-P6.** One failed Cursor open may lock its thread until the server restarts. Its test was stopped before it gave a result.
- **S3.** One provider start repeats its admission check about 35 times. Measured only on a tiny database with tracing on.

## Half done

- The PKG-P6 test, `HARDEN-P6 one failed Cursor open does not lock the thread`, saved as
  `hardening-paused/proofs/packages/p6-cursor-open.patch`. It adds to
  `apps/server/src/jones/orchestration-sync-53b686f2/ProviderSwitch.integration.test.ts`. **Unfinished**: it was never run to a
  result, and it has a type error (it needs `McpProviderSessions`), so the pre-commit check refuses it as a normal source change.

## What each sub-agent was doing at the pause

All four have stopped.

- **accounts**: sweep finished (A1 to A5). It was cross-checking PROC-P1 and PROC-P2 and still had to explain the 16 test failures.
- **processes**: sweep finished (PROC-P1 to P5). It was cross-checking S1 and A1 to A4. A verdict is saved for each, but the usage
  limit cut it off before a closing summary.
- **sessions**: sweep unfinished. S1 and S2 proved, S3 open. It was measuring S2 on unchanged code. Its report lists unread code
  and open leads, including whether startup recovery can start a second process or send a prompt twice.
- **packages**: sweep unfinished. P1 to P5 proved. It was running the PKG-P6 test. Its report lists open leads and unread files.

## Next steps

1. Apply the PKG-P6 patch, fix its type error and run `vp test run <that file> -t "HARDEN-P6"`. Keep or drop the finding.
2. Finish the cross-checks: the 16 failing tests and route c for PROC-P1, then PKG-P1, P3, P4, P5, PROC-P3 and S2.
3. Finish the sessions and packages sweeps from their "next steps" lists.
4. Re-check open pull requests for overlap. On 2026-12-25 none touched `serverCompute/`, `provider-pi` or `provider-muse`.
   Pull request 2055 changes the OpenCode 1 adapter; 1950, 1978 and 2089 change `ProviderSessionManager.ts` elsewhere.
5. Write a failing test in an existing test file for each fix, then the fix. Planned pull requests, most valuable first:
   1. Server starts, and search recovers, after leftover or failed search workers (PROC-P1, P2, P3).
   2. Threads can continue after their provider session is gone (PKG-P5, P4, and P6 if it holds).
   3. Stop and silence end the right provider process (S1, PKG-P3).
   4. Account routing (A1 double read, A2, A3, A5).
6. Sweep again on areas and failure types not covered yet.

## Decisions for the owner

- **PROC-P1.** May the server clear leftover search records by itself, using the state-folder lock as proof that the old server
  is gone? Without that, search stays off until someone deletes the folder.
- **PROC-P1 trade-off.** If someone deletes `server-owner.sqlite` under a running server, the search records are today the only
  thing that stops a second server. With the trial fix, both would run.
- **A4.** For Claude names given without a project and model: require both, or show which instance each name matched?
- **Codex credits.** Auto routing distrusts any account with a credit limit, even with most of its week left. Keep that?

## Not covered

- macOS and Windows paths, signed-in provider tools, packaged builds, real cgroup v2 placement, and memory growth over hours.
- Lint and type checks on any trial patch.
- The unread files listed in the sessions and packages reports.

## To resume

Node `26.15.1` and pnpm `12.14.0` are required, then `pnpm install --frozen-lockfile`. Follow `AGENTS.md`, and branch each fix from a
fresh `main`, not from this branch.
