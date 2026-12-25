# Hardening status: `jones-code-orchestration`, continued

Task `cloud-c259596e`, 2026-12-25. Notes only: this branch is never merged and never gets a pull request.
It continues `cloud/harden-20261225-jones-code-orchestration-paused`, which holds the earlier evidence, patches and reports.

- Effort value: `xhigh` for the lead. Sub-agents: see below.
- Base: `main` at `044fed1bf`. Batch PR 2105 at `ead3169d6`.

## Done

| ID     | Result                                                                                                                                                                          | Where   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| C2     | Second check finished: it stands. An SQL filter on the three turn-item kinds gives the classifier's own decisions, because their type and input are stored as plain text. Fixed | PR 2115 |
| W3, W2 | Fixed together. 3 waits, 400 streamed updates, 500 runs: 9,902 and 9,430 ms CPU before, 352 and 360 ms after                                                                    | PR 2116 |
| W5     | **Dropped.** The doubt holds, see below                                                                                                                                         | none    |

W5: `jones/goals/GoalControl.ts` moves its read position (`afterSequence`) only when it evaluates an event, in `sweepResumeEvents`.
If text updates are skipped, the position stays behind by as long as the text streamed. `sweepResumeEvents` ends the armed resume
once the position is older than the pruned part of the event log (about a day). So the saved variant can lose a resume that
survives today, if the thread is quiet for nearly a day after streaming. A variant that still runs the sweep on skipped events
would avoid this; it was not built.

## In progress

- Sub-agent A, branch `-launch-notices`: T2, then T4.
- Sub-agent B, branch `-stuck-threads`: S1a, then L2.

## Next

1. Review and open pull requests for the two branches above (at most 4 in total).
2. Finish the checks of the report-only findings L1, L5, T3 and T5 where it helps the report.
3. Sweep the areas the earlier reports list as not read, once.
