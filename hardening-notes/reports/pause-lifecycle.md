# LIFECYCLE pause note (paused by the owner's order during sweep 2)

CLAUDE_EFFORT: xhigh
Worktree /home/user/wt/lifecycle, branch cloud/harden-20261225-jones-code-orchestration-lifecycle, base 5470b56eb. Nothing committed or pushed. No production file is changed. No security findings.
Full detail: reports/lifecycle-sweep1.md (if present) and reports/lifecycle-sweep2.md in this folder. Paths below are under apps/server/src/.

## What I was doing

Sweep 2, item 3 and 4: proving candidate S2 (below). I had just started one test that measures how long a new Stop waits behind a stuck one.

## Findings

Sweep 1 (final as findings, each with a failing test; being challenged by other agents, no challenge verdict known to me):

- L1 orchestration-v2/EffectOutbox.ts:630-639. Test EffectOutbox.test.ts:1492. Proposed fix: widen the IN lists of claimableCandidatePredicate (interrupt over active steer; delegated-tasks.stop over checkpoint.capture).
- L2 jones/orchestration/OrphanedRunRecords.ts:188-212. Test OrphanedRunRecords.test.ts:357. Proposed fix: readItems leaves out link_request, feedback_request, handoff_request and unread steers.
- L3 orchestration-v2/ProviderSessionManager.ts:4972-4995. Test ProviderSessionManager.test.ts:15030. Proposed fix: ProviderAdapterThreadInUseError also releases a retained load.
- L5 orchestration-v2/ProviderTurnStartService.ts:5333-5348. Test jones/orchestration-sync-53b686f2/ProviderTurnStartService.test.ts:4444. Proposed fix: when the second capture fails, keep the first admission and continue.
- L4 (PR 2000), L6 (PR 2101) and never-clearing restart holds (PR 2089) are left to those open PRs.

Sweep 2:

- Item 1, start-refusal holds not recovered at startup: DROPPED, final. Deliberate (PR 981 text; jones/startRefusal/Orchestrator.integration.test.ts:1289). The same rule bears on W1 in wakeups-sweep1.md; check that decision before fixing W1.
- S1, a goal checkpoint can leave its thread refusing every later message: behaviour final, intent provisional. jones/goals/continuity/GoalContinuity.ts:545-546 and orchestration-v2/ProviderTurnStartService.ts:1919-1924. Two failing tests. The trial fix passed 15 affected test files (423 passed; the 1 failure was my L5 test) and was then removed; patch in lifecycle/trial-S1.patch. Doubt: the ContinuityRequirement type in packages/provider-core/src/server/jones/GoalContinuityContext.ts names "terminal" as a hold reason. Not yet challenged. No open PR overlaps.
- S2, a linked-task Stop for a run that a server restart ended is never confirmed, and can slow other Stops to that computer: PROVISIONAL.
  - Receiver half shown by a test: ThreadStop.test.ts "a linked task Stop is confirmed for a run that a server restart ended" gets `expected false to be true` (56 others pass). Cause: recovery ends the attempt without providerSettlement (orchestration-v2/ProviderRuntimeRecoveryService.ts:899-908), which jones/remoteDelegation/StopScope.ts requires. But docs/internals/remote.md documents this ("requires provider settlement", "leaves Stop owed"), so this half is by design and that test should NOT be committed as a bug test.
  - Origin half: jones/remoteDelegation/retrySchedule.ts shares one backoff per computer, so a permanently unconfirmed Stop can hold back a new Stop there by up to 5 minutes. PR 1835 lists the delay as an accepted risk. From reading, not measured end to end: stopping a parent re-owes a Stop for each finished linked task (ThreadManagementService.ts:2836-2860), so one past restart there may be enough.
  - Likely an owner decision, not a plain bug. Possible small fix: let the first attempt of a new Stop skip the shared wait.

## Unfinished

- S2 measurement: run stopped; see the end of this file for whatever it printed. Treat it as no result unless it shows a finished run.
- jones/remoteDelegation/FollowUp.ts lines 700-846 not read.
- Item 4: read forceStopThread, interruptThread, stopWorkflow, childNeedsStop, stopDelegatedTasks once; nothing found so far, not a final verdict. Open question: the recursive stopDelegatedTasks call (ThreadManagementService.ts:2943) does not pass remoteDispatch on; not checked whether that matters. jones/pullRequestWatch/checkObservation.ts not read.
- Item 5: unread jones/orchestration files not started.
- Lint, format and typecheck not run on any sweep 2 test edits.

## Uncommitted changes in the worktree (tests only)

- Failing tests for findings, keep: orchestration-v2/EffectOutbox.test.ts (L1), jones/orchestration/OrphanedRunRecords.test.ts (L2), orchestration-v2/ProviderSessionManager.test.ts (L3), jones/orchestration-sync-53b686f2/ProviderTurnStartService.test.ts (L5), jones/goals/continuity/GoalContinuity.test.ts and readerAdmissionStart.testkit.ts (S1).
- Temporary evidence, remove before any commit unless S2 is accepted: jones/orchestration-sync-53b686f2/ThreadStop.test.ts (S2 receiver; copy in lifecycle/evidence-S2-receiver.patch) and jones/remoteDelegation/FollowerSupervision.test.ts (S2 wait measurement, "a new Stop is not held back by another task's Stop that never confirms").
- All of these tests are expected to fail without fixes, so committing them as they are would fail CI.

## Next steps when resumed

1. Finish or drop S2. 2. Read the unfinished parts of items 3, 4 and 5. 3. Have S1 challenged. 4. Lint and typecheck the test edits. 5. Complete lifecycle-sweep2.md. 6. Before any fix, follow the "Update 07:50 UTC" section of BRIEF.md.

## Worktree status and S2 measurement output at the pause

M apps/server/src/jones/goals/continuity/GoalContinuity.test.ts
M apps/server/src/jones/goals/continuity/readerAdmissionStart.testkit.ts
M apps/server/src/jones/orchestration-sync-53b686f2/ProviderTurnStartService.test.ts
M apps/server/src/jones/orchestration-sync-53b686f2/ThreadStop.test.ts
M apps/server/src/jones/orchestration/OrphanedRunRecords.test.ts
M apps/server/src/jones/remoteDelegation/FollowerSupervision.test.ts
M apps/server/src/orchestration-v2/EffectOutbox.test.ts
M apps/server/src/orchestration-v2/ProviderSessionManager.test.ts
