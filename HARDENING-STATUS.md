# Hardening status: `jones-code-orchestration` (PAUSED)

Paused by M Jones on 2026-12-25 at about 08:00 UTC, during the challenge round. Task `cloud-6af5a396`.
**No product code is fixed, and no pull request is open.** This branch holds notes only and is not meant to be merged.

- Base of all the work: `5470b56eb`. `main` had moved to `0a027be91` by the pause.
- Effort value: `xhigh` for the lead and all 4 sub-agents. All four have stopped.
- One low-severity item is left out of these public files and was reported to the owner directly.

## Second pause (2026-12-25, about 08:37 UTC)

Resumed at 08:32 and paused again about five minutes later. This section is newer than everything below it; the rest is unchanged from the first pause.

**Still nothing fixed, nothing new committed on a topic branch, and no pull request opened.** All 4 sub-agents were stopped mid-task.

What changed:

- `main` is now `8f3a892bc`, and batch PR 2105 is at `078aeef6d`. PR 2105 fixes none of our findings. The seven source files for the fixable findings are identical in both.
- New rule: a file that any open pull request touches is left alone, source or test, and the finding goes in the final report instead. Checked against the 116 open pull requests:

| Can be fixed (source file is free) | Report only (open pull request on the source file)                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| T2, T4, W2, W3, W5, C2, S1a, L2    | T1 (1935, 2087, 2105), T3 and T5 (1993), W4 (1459, 2070), C1 (1459, 2105), L1 (1993, 2099), L3 (1950, 2089), L5 and S1b (2089) |

- Two test files are taken as well: `mcp/toolkits/project/handlers.test.ts` (1984, 2105) and `jones/goals/GoalControl.integration.test.ts` (1958, 1978, 2108). The T2 and W5 tests need another existing test file.
- Fresh topic branches exist only in this session's container, with no commits: `-launch-notices` (T2, T4), `-quiet-waits` (W2, W3, W5), `-stuck-threads` (S1a, L2), `-held-messages` (C2). Each would become one pull request.

Half done:

| Agent     | Where it stopped                                                                                                                                                                                                                             |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lifecycle | S1a: fix and four test cases written, in `patches/UNFINISHED-s1a-fix-and-tests.patch`. Without the fix 2 of the 26 tests in the file failed, as intended. The run **with** the fix never finished. L2 and sweep 2 not restarted              |
| Tools     | Challenging C2: comparing a trial SQL filter (`patches/UNFINISHED-c2-trial-filter.patch`) with today's code through `scripts/c2-compare-holds.ts.txt`. **No verdict yet.** T2 and T4 not started                                             |
| Core      | C2: failing test moved to the new base, the same as on the `-core` branch. No fix written. L1, L5, T5 and T3 challenges and sweep 2 not started                                                                                              |
| Wake-ups  | Nothing written. It raised a new doubt about W5: skipping updates delays the reader's position, and `GoalControl` drops a resume whose position falls behind the pruned part of the event log. **Not checked; settle this before fixing W5** |

Next steps on resume:

1. Fetch `main`, list open pull requests again and recheck the table above.
2. Run the S1a tests with the fix, get the C2 verdict, and settle the W5 doubt.
3. Write T2, T4, W2 with W3, and L2.
4. For each fix run the affected tests, typecheck, lint and the strict boundary check, then open at most 4 pull requests without this file. `apps/web` fails its test-file limit until PR 2107 merges; that is expected.
5. Finish the L1, L5, T3 and T5 challenges for the report, then sweep 2.

## Branches

Every test commit below is unfinished: its tests **fail on purpose** until the fix exists.

| Branch                                                     | Last commit | Holds                                 |
| ---------------------------------------------------------- | ----------- | ------------------------------------- |
| `cloud/harden-20261225-jones-code-orchestration-paused`    | this branch | This file and `hardening-notes/`      |
| `cloud/harden-20261225-jones-code-orchestration-core`      | `82c6bc757` | Failing tests for C1, C2              |
| `cloud/harden-20261225-jones-code-orchestration-lifecycle` | `9906e452b` | Failing tests for L1, L2, L3, L5, S1a |
| `cloud/harden-20261225-jones-code-orchestration-wakeups`   | `87f8163ae` | Failing tests for W1, W2, W4          |
| `cloud/harden-20261225-jones-code-orchestration-tools`     | `a6917bf80` | Failing tests for T1 to T4            |

The commit hook formatted and linted those four commits. The strict boundary check was not run on them.

## Findings

Paths are under `apps/server/src/` at `5470b56eb`. "Challenged" means a different agent tried to disprove the finding.
"Prototype" means trial code that passed the related tests and was then removed; it still needs a clean version.

### Challenged and confirmed

| ID  | Severity                                    | Problem and place                                                                                                                                                                                                             | Evidence                                                                                                          | Fix state                                                                                                                                                                                             |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T2  | medium-high                                 | `t3_thread_launch` accepts `notifyOnCompletion` but drops it when the launch has a `clientRequestId` or goes to a linked computer, so the caller is never woken. `mcp/toolkits/project/handlers.ts:432-449`, `:838-866`       | Failing test: got `no notice`, expected `ended: completed`                                                        | Prototype, 114/114 tests. It leaves out the thread-group step and `launchedFrom`                                                                                                                      |
| L3  | medium-high                                 | A thread refused because another Codex client has it open stays refused after that client quits, until the runtime has been idle for 2 minutes or the server restarts. `orchestration-v2/ProviderSessionManager.ts:4968-4995` | Failing test: got `Failure, 1`, expected `Success, 2`. A replay with the real adapter shows a second resume works | Prototype: release the kept load on `ProviderAdapterThreadInUseError`. 481/481                                                                                                                        |
| T1  | medium, high for conversation-bound threads | One refused `t3_worktree_handoff` (for example, branch name taken) blocks every later handoff of that thread. `mcp/WorktreeMcpService.ts:676-680`, `:745-800`                                                                 | Two failing tests: `A handoff already exists`                                                                     | Prototype, 48/48. Two required changes: replacing a reserved row must be opt-in and bump its revision; step back from `checkout_issued` only after a typed Git error with branch and path both absent |
| W3  | medium (speed)                              | Waiting for another thread's answer re-reads that thread on every streamed update. `jones/threadResultDependencies/RequestWatch.ts:61`, `:85-91`                                                                              | 500 runs, 400 updates: 9387 ms CPU today, 252 ms with the trial fix. Measured by the finder only                  | Prototype in `trial-w1w2w3.patch`                                                                                                                                                                     |
| C1  | medium-low to medium                        | After a mode change is pruned from the event log (about a day), queued messages no longer reach the agent at tool steps. `orchestration-v2/EventSink.ts:4276-4280`                                                            | Failing test                                                                                                      | Use fix B (`c1-fixB.patch`), not fix A. 34/34, plus 262 tests in 6 related files. B leaves one case: a rename or PR sync after the active run began                                                   |
| W5  | low to medium (speed)                       | An armed goal resume re-reads its thread on every streamed update. `jones/goals/GoalControl.ts:653-654`                                                                                                                       | 500 messages, 200 updates: 3009 ms to 280 ms                                                                      | **The first proposed fix (`reactor: "withTurnItems"`) is a regression.** The safe variant is in `reports/pause-tools.md`; 71/71                                                                       |
| S1a | high effect, few threads                    | A goal closed or abandoned through `t3_thread_continuity` makes its thread refuse every later message, with no way out in the app. `jones/goals/continuity/GoalContinuity.ts:541-546`                                         | Failing test: `expected 'terminal' to be undefined`                                                               | Use `s1-narrow.patch`, 99/99. **Do not use `trial-S1.patch`**: it also lets abandoned goals with an unresolved effect start                                                                           |
| L2  | low-medium                                  | Startup clean-up closes an unread steer of an ended run, so that message is lost without a notice. `jones/orchestration/OrphanedRunRecords.ts:188-212`                                                                        | Failing test, plus a probe through the real runtime layer                                                         | Prototype, 11/11. The card half was overstated: only the link card loses its "waiting on you" marker                                                                                                  |
| W2  | low                                         | A wait goes silent if its event stream fails. `jones/threadResultDependencies/RequestWatch.ts:85-91`                                                                                                                          | The committed test **proves nothing**: it fails with and without the fix                                          | Fix with W3. Use `w2-test-corrected.patch` and remove its `console.log`                                                                                                                               |

### Not challenged, or challenge unfinished

| ID  | Severity                 | Problem and place                                                                                                                                                                           | State                                                                                                                                                                                                           |
| --- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | medium (provisional)     | A Stop waits behind a held steer when the steer is batched or the Stop is task-owned. `orchestration-v2/EffectOutbox.ts:630-639`                                                            | Leaning confirmed with changes. A batch can hold for about 30 s, not minutes. Unknown: what happens to a batch still pending when Stop overtakes it, and whether `stop-owned` may overtake a checkpoint capture |
| S1b | high effect, few threads | On providers other than Codex, any goal record makes the thread refuse messages. `orchestration-v2/ProviderTurnStartService.ts:1919-1926`                                                   | Confirmed by reading; may be intended. The test has type errors and is only a patch                                                                                                                             |
| L5  | medium, rare             | A first Claude or OpenCode run can stay "running" with nothing executing it, if the second admission check fails. `orchestration-v2/ProviderTurnStartService.ts:5333-5348`                  | Failing test. Not challenged                                                                                                                                                                                    |
| C2  | medium-low               | Held queued messages are never released automatically in busy threads, because unrelated tool events use up the 4,096-row or 8 MB cap. `jones/orchestration/QueueHoldProvenance.ts:363-383` | Failing test. Not challenged. Open question: does a type filter in SQL give exactly the classifier's decisions?                                                                                                 |
| T3  | medium-low               | A keyed launch reports every worktree refusal as an unresolvable base. `jones/mcp/clientLaunch/ClientLaunchService.ts:580-591`                                                              | Failing test. Check that the raw error text exposes nothing it should not                                                                                                                                       |
| T5  | medium-low (speed)       | Launch lookup decodes the whole thread history to find one run. `jones/mcp/clientLaunch/ClientLaunchService.ts:190-193`                                                                     | 10,000 tool calls: 173.7 ms against 0.3 ms. Not challenged                                                                                                                                                      |
| T4  | low                      | `delegate_task` gives base-branch advice when the branch name is the problem. `jones/mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.ts:125-140`                                          | Failing test. Shares its fix with T3                                                                                                                                                                            |
| W4  | low                      | An interval task drifts after a failure before dispatch. `scheduledTasks/ScheduledTaskService.ts:1245`                                                                                      | Failing assertion: `09:02:01` instead of `09:02:00`. One-argument fix                                                                                                                                           |
| S2  | unknown                  | A linked-task Stop for a run that a restart ended is never confirmed, and may delay other Stops to that computer by up to 5 minutes                                                         | Half is documented behaviour. The delay was not measured                                                                                                                                                        |

### Decided not to fix here

- **W1:** a result wake can stay stuck if the server stops while a start is arming it. PR 981 states and tests that a restart does not release held work, and PR 984 builds on it. Owner decision.
- **T6:** a Workstream computer waiting for a person's approval is asked again every 5 seconds without slowing down (721 calls in a simulated hour). Slowing it down would delay noticing the approval. Owner decision.
- **C5:** one unreadable run row may stop the server from starting (`jones/usageLimitRecovery/Transaction.ts:533-585`). Outside this group's files; the corruption was made by hand.
- **L4, L6 and restart holds that never clear:** left to open PRs 2000, 2101 and 2089.
- **Dropped:** C3, and startup recovery for start-refusal holds (deliberate, PR 981).

## What each agent was doing at the pause

| Agent     | Finished                                     | Interrupted                                                                                                            |
| --------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Core      | Sweep 1                                      | Challenging L1. L5, T5 and T3 not started                                                                              |
| Lifecycle | Sweep 1                                      | Sweep 2: measuring S2. Unread: `FollowUp.ts` 700-846, `checkObservation.ts`, the remaining `jones/orchestration` files |
| Wake-ups  | Sweep 1; challenges of T1, T2, L2, L3 and S1 | Only the write-up; `pause-wakeups.md` has the final verdicts                                                           |
| Tools     | Sweep 1; challenges of W1, W2, W3, W5 and C1 | C2 not examined                                                                                                        |

Each agent's own account is in `hardening-notes/reports/pause-<agent>.md`. Where an older report disagrees with this file or a pause note, the newer one is right.

## Next steps

1. Finish the challenges: C2, L1, L5, T3, T5.
2. Bring each branch up to `origin/main`. Compare with batch PR 2105 (head `0ab788070` at the pause): of the files we plan to change, it touches only `mcp/WorktreeMcpService.ts`, away from the T1 lines.
3. Write clean fixes and run the affected tests, typecheck, lint and `node scripts/jones/check-boundary.ts --strict`.
4. Open at most 4 pull requests. Working plan:
   - tools: T1 to T5
   - wake-ups: W2 to W5
   - lifecycle: L1, L2, L3, L5
   - core: C1, C2, S1a
5. Finish sweep 2, then sweep again until two sweeps in a row find nothing worth fixing, or five sweeps are done.

Limits to know when resuming:

- `apps/server` is at 990 of 990 Jones test files, so new cases must go into existing files.
- `apps/web` was already over its own cap on `main` (414 of 413 at `5470b56eb`), so that check fails on any PR until PR 2098 or similar lands.
- The usage limit stopped two sub-agents early on. Both were resumed from saved work.

## `hardening-notes/`

- `reports/`: the shared brief, each agent's reports, challenge notes and pause notes.
- `patches/`: prototypes and tests against `5470b56eb`. Files named `TEMPORARY-*` are experiments, not fixes.
- `scripts/`: benchmark and probe scripts, saved as `.txt` so no tool runs or lints them.
- In the notes, `<scratch>` was a temporary folder and `/home/user/wt/<agent>` was that agent's worktree. Neither survives the session.
