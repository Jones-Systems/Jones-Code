# Hardening status: `jones-code-orchestration`, continued

Task `cloud-c259596e`, 2026-12-25. Notes only: this branch is never merged and never gets a pull request.
It continues `cloud/harden-20261225-jones-code-orchestration-paused`, which holds the earlier evidence, patches and reports.

- Effort value: `xhigh` for the lead. Sub-agents: see below.
- Base: `main` at `044fed1bf`. Batch PR 2105 at `ead3169d6`.

## Done

| ID      | Result                                                                                                                                                                          | Where   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| C2      | Second check finished: it stands. An SQL filter on the three turn-item kinds gives the classifier's own decisions, because their type and input are stored as plain text. Fixed | PR 2115 |
| W3, W2  | Fixed together. 3 waits, 400 streamed updates, 500 runs: 9,902 and 9,430 ms CPU before, 352 and 360 ms after                                                                    | PR 2116 |
| S1a, L2 | Fixed together. Goal tests 97/97 and start-up clean-up tests 11/11; four of the new cases fail on `main`                                                                        | PR 2118 |
| T2, T4  | Fixed together. T2 was challenged by the other sub-agent and held; its one advice (do not wait for the linked group join) was taken                                             | PR 2122 |
| W5      | **Dropped.** The doubt holds, see below                                                                                                                                         | none    |

W5: `jones/goals/GoalControl.ts` moves its read position (`afterSequence`) only when it evaluates an event, in `sweepResumeEvents`.
If text updates are skipped, the position stays behind by as long as the text streamed. `sweepResumeEvents` ends the armed resume
once the position is older than the pruned part of the event log (about a day). So the saved variant can lose a resume that
survives today, if the thread is quiet for nearly a day after streaming. A variant that still runs the sweep on skipped events
would avoid this; it was not built.

## Sub-agents

Both ran at effort `xhigh` and have finished. Their reports are in `hardening-notes/`.
All four branches merged together onto PR 2105 (`ead3169d6`) locally: 379 affected tests and the server typecheck passed.
That run was before the last commit of PR 2122, which merges cleanly too.

## Report only: an open pull request changes the file

Paths under `apps/server/src/`.

| ID  | Place                                           | Taken by         | State                                                                                                           |
| --- | ----------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------- |
| L3  | `orchestration-v2/ProviderSessionManager.ts`    | 1950, 2089       | Challenged and confirmed earlier                                                                                |
| T1  | `mcp/WorktreeMcpService.ts`                     | 1935, 2087, 2105 | Challenged and confirmed earlier                                                                                |
| C1  | `orchestration-v2/EventSink.ts`                 | 1459, 2105       | Challenged and confirmed earlier                                                                                |
| L5  | `orchestration-v2/ProviderTurnStartService.ts`  | 2089             | Second look by reading agrees: `failStartingRun` returns early once the run is no longer "starting" (6519-6525) |
| S1b | `orchestration-v2/ProviderTurnStartService.ts`  | 2089             | By reading; may be intended                                                                                     |
| T3  | `jones/mcp/clientLaunch/ClientLaunchService.ts` | 1993             | Second look by reading agrees: the original error is thrown away                                                |
| T5  | `jones/mcp/clientLaunch/ClientLaunchService.ts` | 1993             | Second look by reading agrees: the whole projection is read and only `runs` is used                             |
| L1  | `orchestration-v2/EffectOutbox.ts`              | 1993, 2099       | Challenge unfinished                                                                                            |
| W4  | `scheduledTasks/ScheduledTaskService.ts`        | 1459, 2070       | Failing assertion only                                                                                          |

## New, not fixed

- An unfinished goal recovery delivery holds its thread for ever (`jones/goals/continuity/GoalContinuity.ts` 376-413 and
  734-763). Comments, tests and PR 746 make the hold deliberate, so this is an owner decision. A narrow option is to release
  a delivery that was never sent.
- By reading: the start-up clean-up closes a secret card but leaves `secretStatus: "pending"`
  (`jones/orchestration/OrphanedRunRecords.ts:120-127`), so the card may stay pinned in the web timeline. Low.
- By reading: after a provider switch, a thread whose goal ended cannot start a new goal (`binding_mismatch`). Low.
- **Confirmed, low to medium:** a thread launched into a new worktree without a message can refuse every message for ever
  (`orchestration-v2/ThreadLaunchService.ts:1264`, `orchestration-v2/Orchestrator.ts:25364-25378`,
  `jones/orchestration/IdleWorktreeAdmission.ts`). It happens when fetching the base fails, the set-up is cancelled, preparation
  fails early, or the server stops then. A restart, a move and a fork do not help; only a new thread does. Mainly agents reach
  it, through `t3_thread_launch`. The launch file is taken by PRs 1957, 1959, 1961, 1964, 1967, 1976 and 1993, and part of the
  hold is deliberate (PR 786), so it is an owner decision. Probe: `hardening-notes/idle-worktree-hold-probe.patch`, output
  `idle2.txt`; it prints outcomes and asserts nothing.
- Low: a launch with a retry key does not record `launchedFrom` (`jones/mcp/clientLaunch/ClientLaunchService.ts:417`, PR 1993).
- Low: `docs/orchestration-v2/orchestrator-mcp-server.md:355` says launch has no retry key, which is wrong (PRs 1993, 2070, 2106).
- By reading: a linked launch held for the receiving owner's review never registers its notice, even once approved. The group
  join asks for its own review there, which can add a second request. Exempting it would loosen a safety check: owner decision.

## Sweep

One pass over the `jones/orchestration` files the earlier reports list as not read (19 files, by reading only). Nothing worth
fixing in a free file. The worktree launch above is the only thing it turned up. No further sweep is planned.

## CI failures that these pull requests did not cause

Both tests are on `main` and fail now and then. Both were reproduced on `main` at `3f4d686a5` and explained on the pull request.

- `jones/runtime/RuntimeCensus.test.ts` "a routine span that fails is still recorded" (seen on PR 2116). The helper `traced` drops
  records whose random span ID ends in `00`, so about 1 run in 256 fails. PR 1993 changes the file.
- `jones/persistence/migrationTemplateStore.test.ts` "never shows a reader a partial file ..." (seen on PR 2115). All readers can
  finish before the first writer has saved anything. Saving one value before the processes start would fix it. No open pull
  request changes the file.

## State at 10:22 UTC

- PR 2118: CI passed, merged by the overseer's side.
- PR 2122: CI passed, open.
- PRs 2115 and 2116: every test passed after one re-run of the job that had hit an unreliable test. The final `Check` job is queued.
- No sub-agent or background job is running. Nothing else is planned.
