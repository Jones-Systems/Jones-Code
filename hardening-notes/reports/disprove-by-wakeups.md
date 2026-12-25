# Disprove job by WAKEUPS (in progress; notes good enough to resume from)

Paths relative to apps/server/src. Prototype fixes and copied tests in /home/user/wt/wakeups are TEMPORARY (revert; keep only my W tests:
scheduledDispatchReliability.test.ts, RequestWatch.test.ts, WakeObligations.test.ts).

T1: leaning CONFIRMED WITH CHANGES. Medium (high for conversation-bound threads). Fix must be opt-in supersede (caller passes the revision it read),
revision old+1, because ConversationPolicy.test.ts ~253-258 expects reserveHandoff with another request to fail handoff_conflict on a reserved row.
T2: leaning CONFIRMED, medium-high. Cause predates merge 60c5f2fd0. Replay cannot notify twice; linked launch notifies only at origin.
L2: CONFIRMED WITH CHANGES, low-medium. Steer half real (requeueUnreadSteers reads only pending/completed items, Orchestrator ~5468-5471, so an
interrupted steer is lost with no notice). Card half overstated: cards answer by feedbackStatus/handoffStatus/linkStatus = pending, not item status
(Orchestrator ~16102, 16191, 16316; client linkRequest.ts:456, feedbackRequest.ts:22, handoffRequest.ts:25); only the link card loses its
"waiting on you" sidebar state (ProjectionStore 13714, 14466-14475). Rare: needs a leftover open turn/node on the same run. PR 913 counted real leftovers
(54 turns, 60 nodes on one VPS) and lists its deliberate exemptions; cards and steers are not mentioned = oversight.
L3: CONFIRMED (reading). Real CodexAdapter raises ProviderAdapterThreadInUseError only from raw -32600 "already has an active writer"
(CodexAdapter.ts 666-672, 14485-14500); CodexStartup.observe clears mayHaveIssued on that rejection (CodexStartup.ts 436-452), so tag = certified not applied.
Other thread settings give another key and another permanent refusal (ProviderSessionManager ~4925-4965).
To check: adapter-level refuse-then-succeed with real adapter; no fresh conversation (isUnappliedSourceResume needs ResumeThreadError).

## Experiments so far (07:55 UTC)

- All four agents' failing tests reproduced in my worktree: T1 2 fail, T2 keyed+linked fail (local passes), L2 fails (link+steer interrupted).
- origin/main 0a027be91: none of the source files involved changed. origin/batch3: only WorktreeMcpService.ts changed (callerRunId/WorkspaceInterrupt hunks at ~646, 835-1042; not T1's lines).
- T1 prototype (opt-in supersedes=revision, revision+1, step back to reserved after typed git error when branch+path absent): WorktreeMcpService.test, ConversationPolicy.test, AdapterProof.test all pass, 48/48. (scratchpad/wakeups/proto_t1.py)
- T2 prototype (keyed notice + link, afterForwarding notice): handlers.test + clientLaunch tests 114/114; calling twice gives 2 dispatches with ONE command id, replayed:true. (proto_t2.py)
- L3 prototype (add `cause._tag === "ProviderAdapterThreadInUseError"` to release condition): ProviderSessionManager.test + RetainedNativeLoads.test + CodexStartup.test 481/481.
  Real CodexAdapter replay: refuse (-32600 active writer) then resume again on the same runtime -> second request is sent and succeeds, so the adapter itself keeps no hold (CodexAdapterV2.test filtered 38/38). (proto_l3.py)
- L2 composite test (recovery + orchestrator.recoverDelegatedTasks) still to run.
  TODO added by lead: S1 from lifecycle-sweep2.md (closed goal record / provider without recovery support refuses every later message): deliberate? clearable? would trial-S1.patch let a turn start that a detached/uncertain goal must hold?
- L2 composite probe (real runtimeLayer: reconcile("startup") then recoverDelegatedTasks twice). Same ended run with unread steer + launch notice:
  without leftover turn/node: steer -> cancelled + system_notice "The agent did not confirm reading your steer ... Resend it if needed: <text>"; notice stays pending.
  with leftover: steer interrupted, launch notice interrupted, NO system_notice. So message is lost silently. (exp_l2.py, l2-probe-before.json)
- L2 prototype (3 card types in the NOT IN list + skip isUnreadSteer after decode): leftover thread then ends exactly like the clean one (steer cancelled + ONE notice after two recovery passes, notice pending); OrphanedRunRecords.test 11/11.
- All prototypes and copied tests reverted from my worktree; saved as scratchpad/wakeups/disprove-prototypes.patch (all four fixes, unformatted trial code).

## S1 notes

- Behaviour confirmed by reading. requirementFor (GoalContinuity.ts:542) terminal hold; ProviderTurnStartService.ts:1919-1926.
- Not deliberate in docs: portable-handoffs.md:47-59, providers.md:270-278 name only delivery history as fence after a record is "detached or retired"; admission.ts:7 comment, admission.test.ts "absent" case. PR 746 body names no terminal hold.
- TRIAL PATCH FAULT: abandonContinuity keeps unresolvedEffect on purpose (model.ts ~505-530 "unresolved effects survive abandonment unchanged"; initializeContinuity "A successor cannot launder uncertainty left on its abandoned predecessor") and accepts DETACHED records (expectedIssue(..., false)). trial isEnded() runs before both the detached and unresolvedEffect checks -> abandoned+unresolved and abandoned+detached would start. close() cannot have either (model.ts closeContinuity).
- TODO: prove with temp test; check who reads "unsupported" at dispatch (CodexRecovery.ts:94), Claude reachability of initialize, registration of tool.
- PROVED: with trial-S1.patch, abandoned+unresolved effect -> start allowed; abandoned+detached -> start allowed; active versions still held. Without patch all four held, and close/abandon tests fail 'terminal'. (scratchpad/wakeups/exp_s1.py; reverted)
- Release today: only owner MCP client (scope.thread undefined) can: successor initialize (Codex only helps), or handoff record to another thread (record leaves -> absent). No web/mobile UI (tool is in jones/mcp/unpresentedToolIds.ts:25). Agent of the thread needs live run; other threads refused (authorize l.206-211).
