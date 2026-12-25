# CORE sweep 1 (final)

CLAUDE_EFFORT: xhigh
Worktree: /home/user/wt/core, HEAD 5470b56eb, not rebased onto the moved main. No source file changed. Three existing test files carry uncommitted failing tests. Nothing committed or pushed.
Not run: typecheck, lint, format, boundary check. The new tests are not formatted yet.
No proposed fix below has been implemented or tried.

No SECURITY finding.

## Findings

### C1. Queued messages stop being delivered at tool steps after a mode change is pruned

- Severity medium-low (was medium; see "Reach"). Confidence high.
- /home/user/wt/core/apps/server/src/orchestration-v2/EventSink.ts:4276-4280 (settings query in canPromoteQueuedAtToolBoundary), with pruning at /home/user/wt/core/apps/server/src/orchestration-v2/ProjectionMaintenance.ts:668-684 and :766-785.
- Trigger: a thread was created in one runtime or interaction mode and later switched. The switch, and every later thread event carrying a mode, is over about a day old and pruned. The user sends a message and queues another while the run works.
- What goes wrong: `thread.created` is never pruned and still holds the original mode. The check takes that as the mode at the run's birth, sees a mismatch and refuses. The queued message waits for the run to end instead of reaching the agent at the next tool step. Nothing is logged.
- Reach, checked with temporary tests through the real dispatch path (since removed):
  - Only a thread's first send writes a mode-carrying thread event before `run.created`. Later sends do not, so they are exposed.
  - Settled threads are NOT affected: the next send writes `thread.unsettled` with the current mode.
  - So it needs an unsettled thread. How common that is was not measured.
- Proof: failing test in /home/user/wt/core/apps/server/src/orchestration-v2/ProjectionMaintenance.test.ts, "steers a queued message at a tool boundary (mode change pruned=%s)". false passes; true fails with `AssertionError: expected false to be true`. Output: core/c1-fail.txt. The test writes its events directly to the event sink; it does not go through a real send.
- Fix options:
  - A: the pruner also keeps each stream's newest mode-carrying thread event. Complete from then on; already pruned threads heal at their next such event. Edits upstream-derived pruning in two places, plus jones/persistence/prunedEventLog.testkit.ts and the keep-rule test at EventLogPruning.test.ts:441.
  - B: in EventSink.ts, if no mode-carrying thread event follows the run's birth, use the current modes; otherwise look back as today. One file, heals existing threads, but only partly: any later thread event sends it back to the old query.
  - B must not look only at the two mode event types: a message carrying a mode records it as `thread.metadata-updated` (Orchestrator.ts:10836-10858).
- Related, by reading only: a run older than the prune boundary loses its own `run.created`, so nothing is promoted into it.
- Why it slipped through: EventLogPruning.test.ts classifies every event-log reader against pruning but scans only jones/. This Jones-added reader is in orchestration-v2/.

### C2. Held queued messages are never released automatically in busy threads

- Severity medium-low. Confidence high on the mechanism.
- /home/user/wt/core/apps/server/src/jones/orchestration/QueueHoldProvenance.ts:363-383 (readAutomaticQueueHolds). Callers: Orchestrator.ts:5255 and :19164.
- Trigger: a run fails, agent or scheduled messages behind it are held, a later run completes, and the retained log has over 4,096 matching events or 8 MB of them.
- What goes wrong: every tool-call update counts toward the cap, though the classifier uses only items of type `error`, `run_interrupt_request` and the "Preparing workspace" command. Over the cap it returns nothing, without a log line, and the messages stay held until someone resumes the queue.
- Proof: failing test in /home/user/wt/core/apps/server/src/jones/orchestration/QueueHoldProvenance.test.ts, "reads the proof past %s unrelated tool calls". 0 passes; 4096 fails with `expected [] to deeply equal [ 'queued' ]`. Output: core/c2-fail.txt.
- Measured (core/bench/holds.ts, only unrelated tool items added): 0 items 6 ms, 1,000 x 2 KB 41 ms, 4,000 x 1 KB 121 ms, all released. 4,200 x 1 KB and 1,000 x 12 KB: not released.
- Fix: one SQL condition selecting only the turn items the classifier reads. The cap is deliberate and stays.
- Not known: how often real threads pass the cap.

### C5. One unreadable run can stop the server from starting

- Severity low. Confidence high on the mechanism, low on it happening in practice.
- /home/user/wt/core/apps/server/src/jones/usageLimitRecovery/Transaction.ts:533-585 (`recover`, no per-thread guard), run at startup through Orchestrator.ts:26828-26836 and serverRuntimeStartup.ts:578.
- Trigger: a live, unsettled thread whose latest executed run hit a usage limit, where that run's row cannot be decoded. The scan runs at every startup.
- What goes wrong: the phase fails, and by reading serverRuntimeStartup.ts:994-1005 the server then refuses commands. The next function, recoverOvertaken, guards the same case: "One unreadable thread keeps its record; it must not stop the server from starting."
- Proof: a temporary test (since removed) set a run's providerInstanceId to a number; recoverUsageLimitObligations failed with UsageLimitRecoveryStartupError. Output: core/c5.txt. Full startup was not run.
- That corruption was made by hand. I found no build that writes such a row, and failing may be deliberate.
- Fix: the same per-thread catch and warning, about 8 lines. PR 1978 edits this file but does not add it.

## Dropped

- C3 (queue not started after a failed checkpoint capture): a run with a pending capture reads as `waiting`, so later sends queue behind it.

## Open-PR overlap

- PRs 1978 and 1993 change ProjectionMaintenance.test.ts from line 506 on; the C1 test is at 355-431. They also add 8 lines at EventLogPruning.test.ts:377, near option A.
- PR 1459's EventSink.ts hunks are not near 4220-4330.
- `git merge-tree` against origin/batch3 was not run; there is no commit yet.

## Read or measured, judged sound

- Read models on synthetic data (401 threads, 337k items, 2.1 GB): shell snapshot 56 ms, settlement sweep 35 ms, awareness 41 ms, recovery queries under 2 ms.
- Writes: 1.3 to 4.6 ms per event, no growth from a 20-run to a 1,500-run thread.
- Stream resume, live budget, text-delta encoding, shell materialization and delivery, wire projection.
- Remote send receipts, held-queue expiry, queued action basis, queued steer batch, tool-boundary reaction.
- Runtime evidence guard, step retention, item positions, message intake claims, owned-task stop, cohort disposal.
- Usage-limit recovery transitions, self-settlement, dispatchMessage mode choice, steer and interrupt, delegated completion, remote task hold and bind.
- Jones hunks in thread mutation and thread fork; Jones diff of the legacy importer; in-memory maps in these files.

## Low observations, no fix proposed

- getTimelinePages with two selections on a 63k-item thread: 275 ms, with a 127 ms event-loop gap. Extreme size.
- Tool-boundary queries on a 130k-event stream: up to 118 ms each. Extreme size.
- Archive and deletion rewrite every run that has a delegated cohort. Upstream-derived, unmeasured.
- CommandObservation polls on the writer connection, and reports "missing" once its evidence is pruned.
- Upstream: a capture left pending over a restart that then fails five times has nobody waiting to restart the queue. Not proved.

## Not read

- LegacyBootstrap.ts, LegacyBootstrapPreflight.ts.
- Parts of Orchestrator.ts: 14372-15185 and remote-task completion after 15400; unchanged upstream code generally.
- ThreadSearch.ts, ThreadFind.ts and messageSearchIndex.ts match upstream and were skipped.

## For another area

- C5 is in usageLimitRecovery, outside my file list.

## Owner decisions
