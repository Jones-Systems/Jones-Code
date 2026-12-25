# WAKEUPS pause status (2026-12-25, paused by order of M Jones)

## What I was doing

Second job: trying to disprove T1, T2, L2, L3, then S1 (added by the lead). The testing was finished; I was collecting last line references before writing the final report. Nothing is running: I started no background commands.
Notes: reports/disprove-by-wakeups.md (working notes). My first job's report is reports/wakeups-sweep1.md (W3, W1, W2, W5, W4), complete.
Paths below are relative to apps/server/src. Base 5470b56eb. No security findings.

## Verdicts

All five agents' failing tests were rerun in my worktree and fail as reported. For S1 that covers the two close/abandon cases; I did not run the S1b test myself.
Compared with origin/main 0a027be91 and origin/batch3 0ab788070: the T, L files are unchanged except mcp/WorktreeMcpService.ts in batch3 (other lines). S1's files are unchanged in batch3; I did not compare them with main.

### T1 (refused worktree handoff blocks later ones): CONFIRMED WITH CHANGES. Final. Medium; high for conversation-bound threads

- Real path: orchestration-v2/runtimeLayer.ts:750-758 provides ConversationPolicy to WorktreeMcpService. The row is reserved (WorktreeMcpService.ts ~745) before the checks (~759-785); a different request is refused at 676-680. Nothing prunes the row (only a "done" row is deleted, ConversationPolicy.ts:419-425).
- Change 1: replacing a reserved row must be opt-in. ConversationPolicy.test.ts ~253-258 expects a different request to get handoff_conflict. Pass the revision that was read, and store revision+1 so a stale holder fails its compare-and-swap.
- Change 2: step "checkout_issued" back to "reserved" only after a typed Git error and only when branch and path are both absent. Unknown or interrupted outcomes stay held on purpose.
- Two handoffs cannot both create a checkout: only one passes reserved -> checkout_issued (by reading, no race test). No checkout can be lost, because a reserved row never ran Git.
- Prototype: 48/48 in WorktreeMcpService, ConversationPolicy and AdapterProof tests.

### T2 (notifyOnCompletion dropped for keyed and linked launches): CONFIRMED. Final. Medium-high

- mcp/toolkits/project/handlers.ts: keyed launches return early (~462-480), the notice is only at ~823, and the tool is registered without afterForwarding (~838-866).
- Correction: the hook was already missing on the Jones side before merge 60c5f2fd0. Nothing found says it was removed on purpose.
- A replay does not notify twice: two calls gave two dispatches with one command id. A linked launch notifies only from the origin (at the peer the caller is undefined; by reading).
- Prototype: 114/114 in handlers and clientLaunch tests. It left out the thread-group step and launchedFrom.

### L2 (OrphanedRunRecords closes cards and unread steers): CONFIRMED WITH CHANGES. Final. Low-medium

- The steer half is real. Probe through the real runtimeLayer (startup recovery, then recoverDelegatedTasks twice): a clean thread gets the steer cancelled plus a "Resend it if needed" notice; a thread with a leftover turn/node gets the steer and the launch notice marked interrupted and no message at all.
- The card half is overstated: cards are answered by linkStatus/feedbackStatus/handoffStatus, not item status (Orchestrator.ts ~16102, ~16191, ~16316). Only the link card loses its "waiting on you" state (ProjectionStore.ts ~13714).
- Rare: needs a leftover open turn/node on the same run. PR 913 counted such leftovers and lists its deliberate exemptions; cards and steers are not mentioned.
- Fix: exempt link_request, feedback_request, handoff_request and isUnreadSteer items; still close everything else, including secret_request. With it the leftover thread ends exactly like the clean one, with one notice. 11/11.

### L3 (thread stays refused after the other Codex client quits): CONFIRMED. Final. Medium-high

- The real adapter raises ProviderAdapterThreadInUseError only for the raw -32600 "already has an active writer" (CodexAdapter.ts:666-672, ~14485-14500), and CodexStartup.ts ~436-452 clears its hold on that refusal. ProviderSessionManager.ts ~4968-4995 does not release it.
- Real CodexAdapter replay: refused, then a second resume on the same runtime is sent and succeeds.
- No fresh conversation: that fallback needs ProviderAdapterResumeThreadError (provider-core ProviderAdapter.ts:442-457). No double resume: release follows a definite refusal (by reading). Only the closing of the idle runtime (2 min) recovers it today.
- Fix: add the tag to the release condition. 481/481 in ProviderSessionManager, RetainedNativeLoads and CodexStartup tests; 38/38 filtered adapter tests.

### S1 (goal record makes the thread refuse every message): CONFIRMED WITH CHANGES. Verdict final, intent provisional. High effect, few threads

- S1a: GoalContinuity.ts:541-542. S1b: ProviderTurnStartService.ts:1919-1926. S1b's extra clause can only hit non-Codex providers, since validateBinding already demands a strong identity (GoalContinuityStore.ts:257).
- Not stated as deliberate: docs/user/portable-handoffs.md:47-59 and docs/internals/providers.md:270-278 name only delivery history as a hold; PR 746's text says nothing. The code does it explicitly, so the owner may want a say on S1b.
- Release: none in the web app. The thread's agent needs a live run, other threads are refused (GoalContinuity.ts:205-211). Only an outside owner client can start a successor goal (helps Codex only) or hand the record to another thread (by reading).
- FAULT in lifecycle/trial-S1.patch, proved: an abandoned goal with an unresolved effect, and an abandoned detached goal, would both start. Both are held today. abandonContinuity keeps the unresolved effect on purpose (model.ts, abandonContinuity and initializeContinuity comments).
- Narrower fix: treat an ended goal as absent only when it is attached and has no unresolved effect, and keep the "terminal" hold line for the rest. 99/99 in jones/goals/continuity, including the close/abandon tests and four probes. This patch covers S1a only.
- Also open, by reading: an active goal with an unresolved effect locks its thread the same way, and a goal closed between a compaction's start and end can leave a pending delivery that holds the thread.

## Uncommitted changes in /home/user/wt/wakeups

Branch cloud/harden-20261225-jones-code-orchestration-wakeups, HEAD 5470b56eb, nothing committed or pushed. Only my W tests (they fail on purpose until W1, W2 and W4 are fixed):

- jones/scheduledTasks/scheduledDispatchReliability.test.ts
- jones/threadResultDependencies/RequestWatch.test.ts
- jones/threadResultDependencies/WakeObligations.test.ts
  Copied tests and prototypes were already reverted before the pause order; the diff matched failing-tests-W1-W2-W4.patch.

## Saved in scratchpad/wakeups (trial code, unformatted, not typechecked or linted)

- failing-tests-W1-W2-W4.patch; disprove-prototypes.patch (T1, T2, L2, L3); s1-narrow.patch (S1a)
- exp_l2.py, exp_s1.py, proto_l3.py (probe tests); tools.patch, lifecycle.patch, s1test.patch (copies of other agents' tests)

## Unfinished and next steps

1. Write the final reports/disprove-by-wakeups.md from this file.
2. Fixes for T1, T2, L2, L3, S1a are prototypes only. Each needs a clean version, its test, typecheck, lint and the strict boundary check, on top of origin/main and merged cleanly with origin/batch3.
3. S1b: limit or drop the non-Codex clause; not prototyped by me. Ask the owner if in doubt.
4. W1-W5 have no fixes; another agent was to challenge them.
