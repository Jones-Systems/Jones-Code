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
| W5      | **Dropped.** The doubt holds, see below                                                                                                                                         | none    |

W5: `jones/goals/GoalControl.ts` moves its read position (`afterSequence`) only when it evaluates an event, in `sweepResumeEvents`.
If text updates are skipped, the position stays behind by as long as the text streamed. `sweepResumeEvents` ends the armed resume
once the position is older than the pruned part of the event log (about a day). So the saved variant can lose a resume that
survives today, if the thread is quiet for nearly a day after streaming. A variant that still runs the sweep on skipped events
would avoid this; it was not built.

## In progress

- Sub-agent A (effort `xhigh`), branch `-launch-notices`: T2 is committed there, T4 is being finished.
- Sub-agent B (effort `xhigh`): trying to disprove A's T2 fix, then settling the idle-worktree candidate below.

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
- Candidate, by reading: a thread launched into a new worktree without a message may refuse messages for ever if its set-up
  fails before the worktree is issued (`orchestration-v2/ThreadLaunchService.ts`, taken by several open pull requests).

## Sweep

One pass over the `jones/orchestration` files the earlier reports list as not read (19 files, by reading only). Nothing worth
fixing in a free file. The candidate above is the only thing it turned up. No further sweep is planned.

## Next

1. Review `-launch-notices` and open the fourth and last pull request.
2. Record the verdict on the candidate, watch CI, and report.
