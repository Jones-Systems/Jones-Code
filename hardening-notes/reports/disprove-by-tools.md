# Disproof pass by TOOLS over W1, W2, W3, W5, C1, C2 (IN PROGRESS, saved as I go)

Working notes, verdicts still provisional. Paths under apps/server/src.

## W1 (provisional: CONFIRMED, low)

- Only Codex starts can arm a hold (jones/startRefusal/model.ts acceptedStartWitness).
- The second trigger in the report ("the event stream drops") looks wrong: acquireDomainEvents (orchestration-v2/Orchestrator.ts:28099-28109) does not set `bounded`, so it cannot overflow. Only a failed replay read can end it. The crash window is the real trigger.
- Double delivery ruled out by reading: DependencyStore.admitWake moves 'resolved' to 'delivered' by generation in one transaction; finishArming updates only `state='armed' AND release_sequence=...`.
- Archive, settle, delete and Stop call store.release, which voids the hold anyway, so voiding at startup loses nothing.
- Heals today on the next accepted start (WakeObligations.ts:114 and :142 accept 'armed'), so also when a restart continuation runs.
- 1970, 1978, 2086 do not touch reconcileAll.

## W2 (provisional: CONFIRMED, low)

- streamStoredEventsFrom is bounded (Orchestrator.ts:28576), 1,000 items or 8 MiB. The consumer only offers to an unbounded queue, so overflow needs a very large burst.
- followWithRetry sleeps 1, 2, 4 ... 60 s and never resets its counter inside one follower: no spin if the queue is failed. An in-place resubscribe would spin.

## W3 (provisional: CONFIRMED)

- Writers of the rows `read` uses: runs only from run.created, run.updated, run.background-work-cancelled, run.output-submitted; runtime requests only from runtime-request.updated; messages only from message.updated (ProjectionStore.ts:3796-3867, 4276, 4320).
- delegatedTaskResultPending reads pending user_message/notification turn items, but it is only asked in the failed-run grace period, which rechecks every 30 s (RequestWatch.ts:166-179).
- RequestWatch no longer asks recoveredQuestionPending.
- Remote admission status changes are not signalled to the watch at all today; remote callers re-ask every 50 s.

## W5 (provisional: CONFIRMED WITH CHANGES; the one-argument fix is NOT safe)

- DispatchGuard.ts:50-54 rejects a guarded start when ANY event of the thread is newer than the captured sequence, message.updated and node.updated included (CommandObservation.ts:28-31 takes MAX(sequence) of all public thread events).
- GoalControl.ts: a rejected start gives `busy`; `complete` then returns and waits for the next stream event (attempts < 3). If the event that caused the rejection is itself message/node.updated, `reactor: "withTurnItems"` hides it, so nothing re-runs evaluate: new stuck state on an idle thread.
- Everything else evaluate reads is signalled by other event types (runs, provider sessions, runtime requests, plans, provider threads, turn items, subagents, thread).
- Candidate safe fix: skip message/node events only while `attempts === 0`, checked inside runForEach. To be proved by a test.
- PROVED: probe test in GoalControl.integration.test.ts (message.updated or node.updated written once between capture and start; reverted). Today: 2 passed (second start succeeds, goal run created). With `reactor: "withTurnItems"`: 2 failed, starts 1, goalRuns 0, reader still open 1.5 s later: the resume is stranded until another event.
- Safe variant tried: in runForEach skip message/node events only while `attempts === 0`. All 71 cases of the file pass, both probes included. CPU for 200 streamed updates: 1616 -> 300 ms (50 messages), 3009 -> 280 ms (500 messages).
- W2 extra: the failing test in failing-tests-W1-W2-W4.patch (RequestWatch.test.ts:128) proves nothing as written. `Watch.layer` is already memoized by the outer `layer()`, so the inner Effect.provide returns the outer watcher and the `Stream.fail` override never runs (added a log line: never printed). It fails with AND without the fix. With `Layer.fresh(Watch.layer)` it fails before the fix and passes after it (both run). Finding holds; the test must be changed.
- Trial fix for W1+W2+W3 together in my worktree: threadResultDependencies tests 117 passed, 1 failed (that W2 test), server typecheck 0 errors. Queue source (effect 4.2.0 Queue.ts:2640-2652, 1280-1297): a failed queue first drains the pending trigger, then fails, so no trigger is lost.
- W1: probe is really wired in production (server.ts:1222-1226, layerStartAdmission). `continueThreadsAfterServerUpdate` defaults to false (serverSettings.ts:625), so a restart does not normally create the start that would heal it.
- W1 extra probes with the trial fix (both added to WakeObligations.test.ts, reverted later): startup finishing AND the live stream replaying the same arming event -> exactly one message.dispatch; closed probe -> hold goes back to `held`, nothing dispatched. All 28 cases of the file pass.
- W1 to check (coordinator): PR 981 says "Replays and startup do not release held/armed work", pinned by jones/startRefusal/Orchestrator.integration.test.ts:1289. Does PR 984 say the same for WakeObligations?
- W1 vs PR 984: 984 does NOT literally state the 981 rule for armed peer holds. What it says: the answer is kept "until a later accepted Codex start passes the admission probe or the owner releases the result", and the same wake-eligibility guard is used for "followers, startup recovery and transactional admission". Its restart tests (WakeObligations.test.ts:219, :299) use a `held` hold only; no peer test restarts with `armed`. 984 is stacked directly on 981, which states and pins the rule (startRefusal/Orchestrator.integration.test.ts:1289). Counter-signal: fc597f462 (2026-12-23) says "an answered request cannot strand its waiter" and added the in-memory retry. -> owner decision, do not fix.

## C1 (notes)

- Register jones/persistence/EventLogPruning.test.ts:24-30 states the rule: Jones readers must cope with upstream's pruner. So fix A (change the pruner) goes against the design; fix B (reader) follows it.
- B is sound: run.created itself is prunable (ProjectionMaintenance.ts:668-684), so a birth row that is still there means every later event of that stream is there too.
- To check: do ordinary sends already write a mode-bearing thread event before run.created (would mask the bug)?
- Trigger real: an ordinary send (start or queue) writes no mode-bearing thread event (listed the events of real dispatches: provider-thread.updated, run.created, run-attempt.created, node.updated, checkpoint-scope.created, message.updated, turn-item.updated), so nothing masks the lost mode change. Masked only when some full-thread event (settle, pin, retitle, PR sync ...) falls after the prune and before the send.
- Every event that can change the modes carries the whole thread, modes included (contracts orchestrationV2.ts:2681-2714; ProjectionStore.ts:3662-3760), so "no mode-bearing event after the birth" really means "modes unchanged".
- Tried both fixes with the C1 test plus ProjectionMaintenance.test.ts and EventLogPruning.test.ts: today 33 pass / 1 fail (the C1 case); fix A 34 pass; fix B 34 pass. Patches: scratchpad/tools/c1-fixA.patch, c1-fixB.patch. Reverted.
