# TOOLS: status at pause (ordered by the owner)

Effort: xhigh. Nothing here is a security finding or private detail.

## What I was doing

Trying to disprove W1, W2, W3, W5, C1 and C2. I had finished all but C2 and was about to read its classifier. Full notes: <scratch>/reports/disprove-by-tools.md. Paths below are under apps/server/src.

## Verdicts

| ID  | Verdict                                                      | State                                                      | Severity              | Action                              |
| --- | ------------------------------------------------------------ | ---------------------------------------------------------- | --------------------- | ----------------------------------- |
| W1  | CONFIRMED WITH CHANGES                                       | final                                                      | low                   | Owner decision, do not fix          |
| W2  | CONFIRMED, but its test proves nothing as written            | final                                                      | low                   | Fix with W3, use the corrected test |
| W3  | CONFIRMED                                                    | final on reasoning; I did not repeat the speed measurement | medium (speed)        | Fix                                 |
| W5  | CONFIRMED WITH CHANGES: the one-argument fix is a regression | final                                                      | low to medium (speed) | Use the safe variant below          |
| C1  | CONFIRMED                                                    | final                                                      | medium                | Ship fix B, not fix A               |
| C2  | not examined                                                 | open                                                       | none given            | Check still to do                   |

### W1

- An `armed` hold is stranded if the server stops before the live consumer finishes it. Only Codex starts arm one. The report's second trigger (stream drops) is wrong: `acquireDomainEvents` (orchestration-v2/Orchestrator.ts:28099-28109) is not bounded, so it cannot overflow.
- PR 984 does not literally state PR 981's rule that startup leaves armed work alone. It says the answer is kept until a later accepted start passes the probe or the owner releases it, and that startup recovery uses the same wake-eligibility guard. Its restart tests (WakeObligations.test.ts:219, :299) cover `held` only. It is stacked on 981, which states the rule and pins it (jones/startRefusal/Orchestrator.integration.test.ts:1289). Counter-signal: commit fc597f462 says an answered request cannot strand its waiter. So: deliberate by inference, not by statement.
- The trial fix was safe: startup plus a replay of the same event gave one dispatch; a closed probe left the hold `held`. 28 cases passed.
- It heals on the next accepted start. `continueThreadsAfterServerUpdate` defaults to false (serverSettings.ts:625), so a restart does not normally cause one.

### W2

- The wait really hangs when the receiver stream fails (jones/threadResultDependencies/RequestWatch.ts:86-91). `followWithRetry` backs off 1 to 60 s, so failing the queue does not spin. A failed queue drains its pending trigger first.
- The original test never injects the failure: `Watch.layer` is already memoized, so the override is not used and the test fails with and without the fix. With `Layer.fresh(Watch.layer)` it fails before and passes after. Both were run.
- Side effect: callers with a time limit get an error early instead of the current state at timeout.

### W3

- Runs, runtime requests and messages are written only by run.created, run.updated, run.background-work-cancelled, run.output-submitted, runtime-request.updated and message.updated (ProjectionStore.ts:3796-3867, 4276, 4320). queueHeld is in the run. Dispatch creates request messages with role `user`, so a move to another run still passes the filter.
- delegatedTaskResultPending can change through turn items, but is only asked in the failed-run grace period, which rechecks every 30 s (RequestWatch.ts:166-179). restartContinuationPending has its own trigger.
- Queue.sliding(1) keeps an offer made during a read.
- Trial of W1, W2 and W3 together: 117 of 118 tests passed (the failure was the faulty W2 test), server typecheck clean. The whole folder was not rerun with the corrected W2 test, only that case.

### W5

- DispatchGuard.ts:50-54 refuses a start if ANY newer event exists on the thread, message.updated and node.updated included. GoalControl then waits for the next stream event. `reactor: "withTurnItems"` hides exactly that event, so the resume is stranded.
- Probe test (event written once between capture and start): today 2 passed; with the proposed argument 2 failed (1 start, 0 goal runs, reader still open).
- Safe variant: all 71 cases passed, both probes included. CPU for 200 streamed updates: 1616 to 300 ms (50 messages), 3009 to 280 ms (500 messages).

### C1

- Real: ordinary sends write no mode-bearing thread event, so the pruned mode change is not masked.
- Fix A (pruner keeps the newest mode-bearing event) and fix B (EventSink uses the current modes when no mode-bearing thread event follows the run's creation) both pass: 34 of 34, against 33 of 34 today. Fix B also passed 262 tests in 6 related files.
- Ship B. The reader register (jones/persistence/EventLogPruning.test.ts:24-30) says Jones readers must cope with upstream's pruner. B leaves the pruner alone and also repairs threads already pruned. It is sound because run.created is itself prunable, so if it is still there, so is every later event.
- Left over with B: if a full-thread event (rename, PR sync) lands after the active run's creation, it behaves as today, waiting for the run to end. A covers that, but only for history pruned after the fix.

### C2: not examined

Open question: does an SQL item-type filter give exactly the classifier's decision, including unknown or old item types, ordering and decode failures? File: jones/orchestration/QueueHoldProvenance.ts:363-383, callers Orchestrator.ts:5255 and :19164.

## My own findings (T1 to T6)

In reports/tools-sweep1.md. None is fixed. T1 and T2 were being challenged by another agent. T6 stays unfixed by decision.

## Worktree /home/user/wt/tools

Branch cloud/harden-20261225-jones-code-orchestration-tools, HEAD 5470b56eb. Nothing committed or pushed. Four uncommitted files, all failing tests for unfixed findings; no prototype or temporary change remains:

- jones/mcp/clientLaunch/ClientLaunchHandlers.test.ts (T3)
- jones/mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.test.ts (T4)
- mcp/WorktreeMcpService.test.ts (T1)
- mcp/toolkits/project/handlers.test.ts (T2)
  These tests fail until the fixes exist, so a branch holding them will fail CI.

No background command is running.

## Next steps

1. Examine C2.
2. Fix W2 and W3 together, W5 with the safe variant, C1 with fix B.
3. Report W1 as an owner decision.
4. Hear the T1 and T2 challenge, then fix T1 to T4 as decided.
5. First bring branches up to origin/main and check against origin/batch3 (BRIEF.md, "Update 07:50 UTC").

## Safe W5 variant (jones/goals/GoalControl.ts:654, replaces the runForEach line)

```ts
            Stream.runForEach(({ event }) =>
              // Streamed text and node progress never make the thread startable, but either one
              // can refuse a start that was already attempted, and then it must be tried again.
              attempts === 0 && (event.type === "message.updated" || event.type === "node.updated")
                ? Effect.void
                : perThread(thread.id)(evaluate()),
            ),
```

## Patch: w2-test-corrected (<scratch>/tools/w2-test-corrected.patch)

Contains one console.log line marked PROBE; remove it before use.

```diff
diff --git a/apps/server/src/jones/threadResultDependencies/RequestWatch.test.ts b/apps/server/src/jones/threadResultDependencies/RequestWatch.test.ts
index 20bb1f2de..938163d1b 100644
--- a/apps/server/src/jones/threadResultDependencies/RequestWatch.test.ts
+++ b/apps/server/src/jones/threadResultDependencies/RequestWatch.test.ts
@@ -125,6 +125,48 @@ it.effect(
     }).pipe(Effect.provide(layer())),
 );

+it.effect("a receiver event stream that fails ends the wait instead of silencing it", () =>
+  Effect.gen(function* () {
+    const f = yield* Fixture.seed;
+    const core = yield* Orchestrator.OrchestratorV2;
+    const watch = yield* Watch.RequestWatch.pipe(
+      Effect.provide(
+        Layer.fresh(Watch.layer).pipe(
+          Layer.provide(
+            Layer.succeed(Orchestrator.OrchestratorV2, {
+              ...core,
+              streamStoredEventsFrom: () => {
+                console.log("PROBE override used");
+                return Stream.fail(
+                  new Orchestrator.OrchestratorDomainEventStreamError({ cause: "overflow" }),
+                );
+              },
+            }),
+          ),
+        ),
+      ),
+    );
+    const input = yield* f.send("stream-loss");
+    const initial = yield* watch.observe({
+      originEnvironmentId: "local",
+      operationId: input.operationId,
+      timeoutMs: 0,
+    });
+    const waiting = yield* watch
+      .observe({
+        originEnvironmentId: "local",
+        operationId: input.operationId,
+        afterToken: initial.token,
+        timeoutMs: Infinity,
+      })
+      .pipe(Effect.exit, Effect.timeoutOption(60_000), Effect.forkScoped);
+    for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
+    yield* TestClock.adjust(60_000);
+    const exit = yield* Fiber.join(waiting);
+    assert.isTrue(exit._tag === "Some" && Exit.isFailure(exit.value), "the wait still hangs");
+  }).pipe(Effect.provide(layer())),
+);
+
 it.effect(
   "active to pending continuation to eventless decline is observed without treating either as an answer",
   () =>
```

## Patch: trial-w1w2w3 (<scratch>/tools/trial-w1w2w3.patch)

```diff
diff --git a/apps/server/src/jones/threadResultDependencies/DependencyReactor.ts b/apps/server/src/jones/threadResultDependencies/DependencyReactor.ts
index 0e606f8cb..9cb5a584e 100644
--- a/apps/server/src/jones/threadResultDependencies/DependencyReactor.ts
+++ b/apps/server/src/jones/threadResultDependencies/DependencyReactor.ts
@@ -335,7 +335,15 @@ const make = Effect.gen(function* () {
       const reconcileAll = untilReconciled(
         "all",
         "Dependency recovery failed; retrying",
-        reconcile(),
+        Effect.gen(function* () {
+          for (const hold of yield* store.wakes.armed()) {
+            const open = Option.isSome(probe)
+              ? yield* probe.value.open(hold.waiter_thread_id)
+              : false;
+            yield* mutate(store.wakes.finishArming(hold, open));
+          }
+          yield* reconcile();
+        }),
       );
       // Run a subscriber for the life of the startup scope. If it ends or fails, back off and
       // resubscribe, then reconcile everything once so changes made while it was down are seen.
diff --git a/apps/server/src/jones/threadResultDependencies/RequestWatch.ts b/apps/server/src/jones/threadResultDependencies/RequestWatch.ts
index b3e166be3..0b0663361 100644
--- a/apps/server/src/jones/threadResultDependencies/RequestWatch.ts
+++ b/apps/server/src/jones/threadResultDependencies/RequestWatch.ts
@@ -58,7 +58,7 @@ const make = Effect.gen(function* () {
             });
           // The Jones subscription precedes all reads; event replay starts at a captured cursor.
           const subscription = yield* changes.subscribe;
-          const triggers = yield* Queue.unbounded<void>();
+          const triggers = yield* Queue.sliding<void, Orchestrator.OrchestratorV2Error>(1);
           yield* Stream.fromSubscription(subscription).pipe(
             Stream.runForEach(() => Queue.offer(triggers, undefined)),
             Effect.forkScoped,
@@ -86,7 +86,14 @@ const make = Effect.gen(function* () {
               yield* orchestrator
                 .streamStoredEventsFrom({ threadId: target, afterSequence: cursor })
                 .pipe(
+                  Stream.filter(
+                    ({ event }) =>
+                      event.type !== "node.updated" &&
+                      event.type !== "turn-item.updated" &&
+                      (event.type !== "message.updated" || event.payload.role === "user"),
+                  ),
                   Stream.runForEach(() => Queue.offer(triggers, undefined)),
+                  Effect.catch((error) => Queue.fail(triggers, error)),
                   Effect.forkScoped,
                 );
               // The first request read may have preceded subscription; repeat it below.
diff --git a/apps/server/src/jones/threadResultDependencies/WakeObligations.ts b/apps/server/src/jones/threadResultDependencies/WakeObligations.ts
index ffaef8143..4396d882b 100644
--- a/apps/server/src/jones/threadResultDependencies/WakeObligations.ts
+++ b/apps/server/src/jones/threadResultDependencies/WakeObligations.ts
@@ -154,6 +154,17 @@ export function makeWakeObligations(sql: SqlClient.SqlClient, tables: JonesTable
     }>`SELECT dependency_id,generation,release_sequence
       FROM jones_peer_wake_holds WHERE release_event_id = ${eventId} AND state = 'armed'`;
   });
+  const armed = Effect.fn("WakeObligations.armed")(function* () {
+    if (!(yield* available)) return [];
+    return yield* sql<{
+      dependency_id: string;
+      generation: number;
+      release_sequence: number;
+      waiter_thread_id: ThreadId;
+    }>`SELECT h.dependency_id,h.generation,h.release_sequence,d.waiter_thread_id
+      FROM jones_peer_wake_holds h JOIN jones_thread_result_dependencies d ON d.dependency_id = h.dependency_id
+      WHERE h.state = 'armed'`;
+  });
   const finishArming = Effect.fn("WakeObligations.finishArming")(function* (
     hold: { dependency_id: string; generation: number; release_sequence: number },
     open: boolean,
@@ -176,5 +187,5 @@ export function makeWakeObligations(sql: SqlClient.SqlClient, tables: JonesTable
     yield* sql`UPDATE jones_peer_wake_holds SET state = 'void' WHERE dependency_id IN
       (SELECT dependency_id FROM jones_thread_result_dependencies WHERE waiter_thread_id = ${threadId} AND state = 'released')`;
   });
-  return { available, holdState, bind, certified, events, armedBy, finishArming, voidReleased };
+  return { available, holdState, bind, certified, events, armedBy, armed, finishArming, voidReleased };
 }
```

## Patch: c1-fixB (<scratch>/tools/c1-fixB.patch)

```diff
diff --git a/apps/server/src/orchestration-v2/EventSink.ts b/apps/server/src/orchestration-v2/EventSink.ts
index 4e628860b..17013cdb1 100644
--- a/apps/server/src/orchestration-v2/EventSink.ts
+++ b/apps/server/src/orchestration-v2/EventSink.ts
@@ -4278,15 +4278,24 @@ const layerBase: Layer.Layer<
             FROM orchestration_events WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
               AND event_type LIKE 'thread.%' AND sequence < ${rows[0].sequence} AND json_type(payload_json, '$.runtimeMode') = 'text'
             ORDER BY sequence DESC LIMIT 1`;
+              // Pruning can drop the mode change that preceded the birth. While the birth itself is
+              // kept, so is every later event: with no mode-bearing one, the modes never changed.
+              const later = yield* sql`SELECT 1 FROM orchestration_events
+            WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
+              AND event_type LIKE 'thread.%' AND sequence > ${rows[0].sequence} AND json_type(payload_json, '$.runtimeMode') = 'text' LIMIT 1`;
+              const modes =
+                later.length === 0
+                  ? { runtime_mode: input.runtimeMode, interaction_mode: input.interactionMode }
+                  : settings[0];
               births.set(
                 runId,
-                settings[0] === undefined
+                modes === undefined
                   ? null
                   : {
                       sequence: rows[0].sequence,
                       queuedToolBoundaryEligible: rows[0].eligible === 1,
-                      runtimeMode: settings[0].runtime_mode,
-                      interactionMode: settings[0].interaction_mode,
+                      runtimeMode: modes.runtime_mode,
+                      interactionMode: modes.interaction_mode,
                     },
               );
             }
```

## Patch: c1-fixA (<scratch>/tools/c1-fixA.patch)

```diff
diff --git a/apps/server/src/orchestration-v2/ProjectionMaintenance.ts b/apps/server/src/orchestration-v2/ProjectionMaintenance.ts
index 9e922c008..118b7aac6 100644
--- a/apps/server/src/orchestration-v2/ProjectionMaintenance.ts
+++ b/apps/server/src/orchestration-v2/ProjectionMaintenance.ts
@@ -678,6 +678,17 @@ export const layer: Layer.Layer<
                 WHERE newer.aggregate_kind = event.aggregate_kind
                   AND newer.stream_id = event.stream_id
               ) THEN 0
+              -- The tool-boundary check reads the modes a thread had when a run was created.
+              WHEN event.event_type LIKE 'thread.%'
+                AND json_type(event.payload_json, '$.runtimeMode') = 'text'
+                AND event.sequence = (
+                  SELECT MAX(mode.sequence) FROM orchestration_events AS mode
+                  WHERE mode.aggregate_kind = event.aggregate_kind
+                    AND mode.stream_id = event.stream_id
+                    AND mode.sequence <= ${throughSequence}
+                    AND mode.event_type LIKE 'thread.%'
+                    AND json_type(mode.payload_json, '$.runtimeMode') = 'text'
+                ) THEN 0
               ELSE 1
             END AS prunable
           FROM orchestration_events AS event
@@ -751,6 +762,13 @@ export const layer: Layer.Layer<
               INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
               SELECT sequence FROM _prune_stream_heads
             `;
+            yield* sql`
+              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
+              SELECT MAX(sequence) FROM orchestration_events
+              WHERE sequence <= ${throughSequence} AND aggregate_kind = 'thread'
+                AND event_type LIKE 'thread.%' AND json_type(payload_json, '$.runtimeMode') = 'text'
+              GROUP BY stream_id
+            `;
             yield* sql`
               INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
               SELECT json_extract(event.payload_json, '$.promptSequence')
```
