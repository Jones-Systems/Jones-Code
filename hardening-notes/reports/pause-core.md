# CORE paused (ordered by M Jones)

Two jobs: my own sweep (finished, reports/core-sweep1.md) and disproving L1, L5, T5 and T3 (barely past L1). Nothing committed or pushed.

## Own findings: status

- C1 (medium-low) and C2 (medium-low): failing tests exist, no fix written. Another agent is challenging them. A/B for C1 not chosen; the coordinator leans B.
- Requested note, cases option B for C1 leaves broken (by reading, not tested):
  - Any thread event carrying a mode after the run was created, such as a title or metadata update, sends the check back to the old look-back, which can still find only the outdated `thread.created`.
  - The active run and the queued message must both pass, so such an event after the active run's creation is enough to refuse.
  - A run whose own `run.created` was pruned is still refused.
  - A real mode change after the run began is refused too, which is correct.

## Disproving job: verdicts, all PROVISIONAL

### L1: leaning CONFIRMED WITH CHANGES, severity medium rather than medium-high

Read so far (apps/server/src unless noted):

- The claim rule is as described (orchestration-v2/EffectOutbox.ts:630-639). No shared lock between steer and interrupt was found below it, so this rule is the gate.
- "Minutes" is wrong for batches. They go only to Codex and Claude (jones/orchestration/QueuedSteerBatch.ts, validateQueuedSteerBatch). Codex steers stop at 30 s (jones/orchestration/LateSteer.ts:13); Claude's return once the message is offered. The comment about minutes is about Cursor.
- A task-owned Stop over a plain steer looks reachable, for example a delegated child on Cursor. By reading only.
- "An overtaken batch must be requeued like a plain steer" is wrong for a user Stop: requeueUnreadSteers in Orchestrator.ts drops user steers and writes a "Steer delivery not confirmed" notice. The existing test mode "completed after Stop" in QueuedSteerBatch.integration.test.ts also expects no resend.
- Companion gap: settling a stopped run retires only `provider-turn.steer` effects (Orchestrator.ts:19631; RunExecutionService.ts near 1370 for failed runs), not batches. A held batch could still block the checkpoint and the next send.
- Open: a batch still pending when Stop overtakes it may show as delivered with no notice. Automatic tool-boundary batches can already be overtaken this way.
- Not checked: whether stop-owned may safely overtake a checkpoint capture; PRs 2099, 2101 and 2089.

### L5, T5, T3: NOT STARTED. Claims read only. No verdict.

## Uncommitted changes in /home/user/wt/core (left as they are)

KEEP, failing tests that prove findings, not formatted:

- apps/server/src/orchestration-v2/ProjectionMaintenance.test.ts (C1)
- apps/server/src/jones/orchestration/QueueHoldProvenance.test.ts (C2)
  TEMPORARY, must be reverted, never commit as a fix:
- apps/server/src/orchestration-v2/EffectOutbox.ts: experiment switched by the TEMP_FIX environment variable. Even with it off, it already lets interrupt-owned overtake a plain steer, so "off" is not the original rule for that pair.
- apps/server/src/jones/orchestration/QueuedSteerBatch.integration.test.ts: the "TEMP stop overtakes" cases at the end.
- Originals: scratchpad/core/disprove/EffectOutbox.orig.ts and QueuedSteerBatch.orig.ts.

## Background command

Task b2ybodwt0 (that experiment, fix off then on) was stopped before it finished. Raw output is below; I have not analysed it, so do not treat it as evidence.

## Next steps

1. Rerun the experiment, settle L1's open question, then revert the two temporary files.
2. Check stop-owned over a checkpoint capture, and the three PRs.
3. Do L5, T5 and T3 from the start.
4. Finish reports/disprove-by-core.md, which holds only early L1 notes.
5. After the challenge result, fix C2, then C1. Rebase on origin/main first, as BRIEF.md says.

## Raw state at pause

```
5470b56eb5017c4196dae5d7cb51de4b73dfaa25
 M apps/server/src/jones/orchestration/QueueHoldProvenance.test.ts
 M apps/server/src/jones/orchestration/QueuedSteerBatch.integration.test.ts
 M apps/server/src/orchestration-v2/EffectOutbox.ts
 M apps/server/src/orchestration-v2/ProjectionMaintenance.test.ts
total 200
drwxr-xr-x 2 root root   4096 Dec 25 07:59 .
drwxr-xr-x 7 root root   4096 Dec 25 07:59 ..
-rw-r--r-- 1 root root  74340 Dec 25 07:59 EffectOutbox.orig.ts
-rw-r--r-- 1 root root 106905 Dec 25 07:59 QueuedSteerBatch.orig.ts
-rw-r--r-- 1 root root    172 Dec 25 07:59 l1-off.txt
-rw-r--r-- 1 root root    424 Dec 25 07:59 l1.jsonl
{"fix":"off","kind":"batch","state":"held","interruptedFirst":0,"steeredAtStop":1,"steeredTotal":1,"startedTotal":["first"],"run":"running","queued":[],"items":[["m:a","completed"],["m:b","completed"],["m:c","completed"]],"notices":[],"outbox":[["provider-turn.start","succeeded",1,null],["provider-turn.steer-batch","running",1,null],["delegated-tasks.stop","pending",0,null],["provider-turn.interrupt","pending",0,null]]}
note: You are running `vp test` as a Vite+ built-in command. If you meant to run the test npm script, use `vpr test` instead.

 RUN  v5.1.2 /home/user/wt/core/apps/server

processes still in my worktree:
```
