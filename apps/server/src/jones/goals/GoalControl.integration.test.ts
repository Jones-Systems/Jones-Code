/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
  RunId,
  NodeId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadGoalInput } from "@t3tools/contracts/jones/threadGoal";
import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAdapterShape,
  ProviderAdapterSessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { useReplayWorkspaceCopies } from "../orchestration/replayWorkspace.testkit.ts";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { copyReplayDatabase } from "../orchestration/replayDatabase.testkit.ts";
import * as ServerConfig from "../../config.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Failover from "../codexFailover/CodexFailover.testkit.ts";
import * as GoalStart from "./GoalStartDispatch.ts";
import * as GoalControl from "./GoalControl.ts";
import { ProviderAdapterSteerRunError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Controls from "../../orchestration-v2/ProviderTurnControlService.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as McpAppModelContext from "../../mcpApps/McpAppModelContext.ts";
import { makeRestartHold } from "../orchestration/RestartHold.testkit.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import {
  isGoalNotificationDeliveryUnknown,
  isGoalNotificationNotDelivered,
} from "./GoalNotificationDelivery.ts";
import { makeCommandObservationQuery } from "../../orchestration-v2/CommandObservation.ts";
import { layerReaderDatabase, traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";

useReplayWorkspaceCopies();

const instanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("armed-goal-thread");
const sessionId = ProviderSessionId.make("armed-goal-session");
const modelSelection = { instanceId, model: "test" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This fixture records starts without launching a provider"),
} as ProviderAdapterShape;
const database = copyReplayDatabase(Sqlite.layerMemory, Sqlite.layerFromPath);
const ResumeSubscription = Context.Reference<boolean>("test/ResumeSubscription", {
  defaultValue: () => false,
});
const replayLayer = (
  eventStoreLayer: Layer.Layer<EventStore.EventStoreV2, never, SqlClient.SqlClient>,
) =>
  Replay.layerWithRegistry({ name: "armed-goal-resume" }, Registry.layerFromAdapters([adapter]), {
    databaseLayer: database,
    eventStoreLayer,
    runEffectWorker: false,
    serverConfigLayer: ServerConfig.layerTest(process.cwd(), { prefix: "armed-goal-resume-" }).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    ),
  });
const threadLayer = (replay: ReturnType<typeof replayLayer>) =>
  Layer.effect(
    Threads.ThreadManagementService,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return Threads.ThreadManagementService.of({
        getThreadShell: orchestrator.getThreadShell,
        getThreadRecords: orchestrator.getThreadRecords,
        getProjectThreadRecords: (
          input: Parameters<
            Threads.ThreadManagementService["Service"]["getProjectThreadRecords"]
          >[0],
          fields: Parameters<
            Threads.ThreadManagementService["Service"]["getProjectThreadRecords"]
          >[1],
        ) => orchestrator.getThreadRecords(input.threadId, fields),
        dispatch: orchestrator.dispatch,
      } as unknown as Threads.ThreadManagementService["Service"]);
    }),
  ).pipe(Layer.provide(replay));
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("synthetic"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "armed-test",
  client: undefined,
  thread: { threadId, providerInstanceId: instanceId, providerSessionId: "synthetic-credential" },
};
function fixtureLayer(status: "paused" | "blocked" = "paused") {
  let goal: OrchestrationV2ProviderGoal | null = {
    objective: "Complete the assigned project",
    status,
    tokensUsed: 42,
  };
  let attached = true;
  let stopped = false;
  let mutations = 0;
  let startCalls = 0;
  let observeCalls = 0;
  let afterRead: (() => void) | undefined;
  let loseObservation = false;
  let beforeSubscription = Effect.void;
  let afterRegistration: Effect.Effect<void> | undefined;
  let beforeConsume: Effect.Effect<void> | undefined;
  let beforeReplay: Effect.Effect<void> | undefined;
  let afterReplay: Effect.Effect<void> | undefined;
  let afterNativeRead: Effect.Effect<void> | undefined;
  let registrationHighWater: number | undefined;
  const observedHistory = Layer.effect(
    EventStore.EventStoreV2,
    Effect.gen(function* () {
      const store = yield* EventStore.EventStoreV2;
      return EventStore.EventStoreV2.of({
        ...store,
        latestSequence: (input) =>
          store.latestSequence(input).pipe(
            Effect.tap(
              Effect.fnUntraced(function* (highWater) {
                if (
                  !(yield* ResumeSubscription) ||
                  input?.threadId !== undefined ||
                  afterRegistration === undefined
                )
                  return;
                registrationHighWater = highWater;
                const effect = afterRegistration;
                afterRegistration = undefined;
                yield* effect;
              }),
            ),
          ),
        read: (input) => {
          // EventSink's registration replay has a page limit. These gates surround only
          // GoalControl's finite stored replay, preserving real storage and event values.
          if (input?.throughSequence === undefined || input.limit !== undefined)
            return store.read(input);
          return Stream.unwrap(
            Effect.gen(function* () {
              const before = beforeReplay;
              const after = afterReplay;
              beforeReplay = undefined;
              afterReplay = undefined;
              if (before !== undefined) yield* before;
              return Stream.concat(
                store.read(input),
                Stream.fromEffect(after ?? Effect.void).pipe(Stream.drain),
              );
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(EventStore.layer));
  const replay = replayLayer(observedHistory);
  const threads = threadLayer(replay);
  type StartInput = Parameters<GoalStart.GoalStartDispatch["Service"]["start"]>[0];
  let beforeStart: Effect.Effect<void> | ((input: StartInput) => Effect.Effect<void>) = Effect.void;
  let readers = 0;
  let closed: Queue.Queue<void>;
  let captures: Queue.Queue<void>;
  let attempts: Queue.Queue<void>;
  let observations: Queue.Queue<void>;
  const signals = Layer.effectDiscard(
    Effect.gen(function* () {
      closed = yield* Queue.unbounded<void>();
      captures = yield* Queue.unbounded<void>();
      attempts = yield* Queue.unbounded<void>();
      observations = yield* Queue.unbounded<void>();
    }),
  );
  let runtime = {
    instanceId,
    providerSessionId: sessionId,
    controlGoal: (input) =>
      Effect.gen(function* () {
        if (!(yield* input.revalidate))
          return { outcome: "stale" as const, goal: null, reason: "stale" };
        if (input.action !== "read") {
          mutations++;
          goal =
            input.action === "clear"
              ? null
              : {
                  ...goal!,
                  ...(input.action === "pause"
                    ? { status: "paused" as const }
                    : { objective: input.objective! }),
                };
        }
        if (input.action === "read") {
          const callback = afterRead;
          afterRead = undefined;
          callback?.();
          const effect = afterNativeRead;
          afterNativeRead = undefined;
          if (effect !== undefined) yield* effect;
        }
        return {
          outcome: input.action === "read" ? ("observed" as const) : ("applied" as const),
          goal,
          reason: "native-read",
        };
      }),
  } as ProviderAdapterSessionRuntime;
  const sessions = Layer.mock(Sessions.ProviderSessionManagerV2)({
    get: () => Effect.sync(() => (stopped ? Option.none() : Option.some(runtime))),
    isMcpCallerAttached: (input) =>
      Effect.succeed(
        attached &&
          input.mcpCredentialId === "synthetic-credential" &&
          input.providerSessionId === sessionId,
      ),
  });
  const observedSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Track reader lifetime and let tests pause subscription or event consumption.
      // The real sink still supplies registration, replay, and every event.
      const stream = ((input: Parameters<typeof sink.stream>[0]) =>
        Stream.unwrap(
          Effect.sync(() => {
            readers++;
            return Stream.unwrap(beforeSubscription.pipe(Effect.as(sink.stream(input)))).pipe(
              Stream.provideService(ResumeSubscription, true),
              Stream.tap(() => {
                const effect = beforeConsume;
                beforeConsume = undefined;
                return effect ?? Effect.void;
              }),
              Stream.ensuring(
                Effect.sync(() => {
                  readers--;
                  if (readers === 0) Queue.offerUnsafe(closed, undefined);
                }),
              ),
            );
          }),
        )) as typeof sink.stream;
      return EventSink.EventSinkV2.of({ ...sink, stream });
    }),
  ).pipe(Layer.provide(replay));
  const observedStarts = Layer.effect(
    GoalStart.GoalStartDispatch,
    Effect.gen(function* () {
      const starts = yield* GoalStart.GoalStartDispatch;
      return GoalStart.GoalStartDispatch.of({
        capture: (id) =>
          starts.capture(id).pipe(Effect.tap(() => Queue.offer(captures, undefined))),
        observe: (id, request) =>
          Effect.sync(() => {
            observeCalls++;
          }).pipe(
            Effect.andThen(
              loseObservation
                ? Effect.succeed({
                    outcome: "unknown" as const,
                    reason: "dispatch_readback_unresolved",
                  })
                : starts
                    .observe(id, request)
                    .pipe(Effect.tap(() => Queue.offer(observations, undefined))),
            ),
          ),
        start: (input) =>
          Effect.gen(function* () {
            startCalls++;
            yield* typeof beforeStart === "function" ? beforeStart(input) : beforeStart;
            const result = yield* starts.start(input);
            yield* Queue.offer(attempts, undefined);
            return loseObservation
              ? { outcome: "unknown" as const, reason: "dispatch_readback_unresolved" }
              : result;
          }),
      });
    }),
  ).pipe(Layer.provide(GoalStart.layer.pipe(Layer.provide(threads), Layer.provide(replay))));
  const layer = GoalControl.layerFromEventStore.pipe(
    Layer.provide(observedHistory),
    Layer.provide(observedStarts),
    Layer.provide(observedSink),
    Layer.provide(sessions),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(threads),
    Layer.provideMerge(replay),
    Layer.provideMerge(database),
    Layer.provide(signals),
  );
  return {
    layer,
    mutations: () => mutations,
    starts: () => startCalls,
    observations: () => observeCalls,
    waitClosed: Effect.suspend(() => Queue.take(closed)),
    waitCapture: Effect.suspend(() => Queue.take(captures)),
    waitAttempt: Effect.suspend(() => Queue.take(attempts)),
    waitObservation: Effect.suspend(() => Queue.take(observations)),
    readers: () => readers,
    afterRegistration: (effect: Effect.Effect<void>) => {
      afterRegistration = effect;
    },
    registrationHighWater: () => registrationHighWater,
    beforeConsume: (effect: Effect.Effect<void>) => {
      beforeConsume = effect;
    },
    beforeReplay: (effect: Effect.Effect<void>) => {
      beforeReplay = effect;
    },
    afterReplay: (effect: Effect.Effect<void>) => {
      afterReplay = effect;
    },
    afterNextReadEffect: (effect: Effect.Effect<void>) => {
      afterNativeRead = effect;
    },
    beforeSubscription: (effect: Effect.Effect<void>) => {
      beforeSubscription = effect;
    },
    goal: (value: OrchestrationV2ProviderGoal | null) => {
      goal = value;
    },
    lose: (value: boolean) => {
      loseObservation = value;
    },
    beforeStart: (effect: Effect.Effect<void> | ((input: StartInput) => Effect.Effect<void>)) => {
      beforeStart = effect;
    },
    afterNextRead: (callback: () => void) => {
      afterRead = callback;
    },
    replaceRuntime: () => {
      runtime = { ...runtime };
    },
    detach: () => {
      attached = false;
    },
    stop: () => {
      stopped = true;
    },
  };
}
const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project"),
    title: "Goal",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("owner"),
    messageId: MessageId.make("owner"),
    threadId,
    text: "Finish the project",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const provider = projection.providerThreads[0]!;
  const owner = {
    ...projection.runs[0]!,
    providerThreadId: provider.id,
    status: "running" as const,
  };
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("running"),
        type: "run.updated",
        threadId,
        runId: owner.id,
        occurredAt: now,
        payload: owner,
      },
      {
        id: EventId.make("attach"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...provider,
          goal: { objective: "Complete the assigned project", status: "paused", tokensUsed: 42 },
          providerSessionId: sessionId,
          nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
        },
      },
    ],
  });
  const service = yield* GoalControl.GoalControl;
  const read = yield* service.execute(scope, { action: "read" });
  const input: ThreadGoalInput = {
    action: "resume",
    clientRequestId: "resume",
    controlToken: read.controlToken,
  };
  const complete = Effect.fn("test.complete")(function* () {
    const mark = yield* sink.latestSequence({ threadId });
    yield* sink.write({
      events: [
        {
          id: EventId.make("completed"),
          type: "run.updated",
          threadId,
          runId: owner.id,
          occurredAt: now,
          payload: { ...owner, status: "completed", completedAt: now },
        },
      ],
    });
    return mark;
  });
  let heartbeat = 0;
  const tick = Effect.fn("test.tick")(function* () {
    const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`tick:${heartbeat++}`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
  });
  const stop = Effect.fn("test.stop")(function* () {
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId,
    });
    const sql = yield* SqlClient.SqlClient;
    const markers = yield* sql<{
      readonly sequence: number;
    }>`SELECT sequence FROM orchestration_events
      WHERE stream_id = ${threadId} AND event_type = 'turn-item.updated'
        AND json_extract(payload_json, '$.type') = 'run_interrupt_request'`;
    expect(markers).toHaveLength(1);
    expect((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status).toBe("completed");
    return markers[0]!.sequence;
  });
  // Query a receipt without impersonating the ended foreground caller. The fixture shares
  // its namespace deliberately so the public idempotency result can be inspected.
  const receipt = (
    input = {
      action: "resume",
      clientRequestId: "resume",
      controlToken: read.controlToken,
    } as ThreadGoalInput,
  ) =>
    service.execute(
      {
        ...scope,
        thread: undefined,
        client: { sessionId: "synthetic-client", label: "Test", access: "full-access" },
      },
      { ...input, threadId },
    );
  const nextStart = (mark: number) =>
    sink.stream({ threadId, afterSequence: mark }).pipe(
      Stream.filter(({ event }) => event.type === "run.created" && event.payload.id !== owner.id),
      Stream.take(1),
      Stream.runHead,
    );
  return {
    service,
    sink,
    orchestrator,
    owner,
    provider,
    now,
    input,
    complete,
    stop,
    nextStart,
    tick,
    receipt,
  };
});
const makeGate = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  return {
    entered: Deferred.await(entered),
    release: Deferred.succeed(release, undefined),
    hold: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
  };
});
it.effect("pruned Stop before registration discards a completed owner's resume", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const release = yield* Deferred.make<void>();
    fixture.beforeSubscription(Deferred.await(release));
    yield* f.service.execute(scope, f.input);
    yield* f.complete();
    const marker = yield* f.stop();
    yield* f.tick();
    const head = yield* f.sink.latestSequence({ threadId });
    // Deterministic keep-rule deletion bypasses the production retention delay.
    expect(yield* pruneEventLogLikeUpstream(head)).toContain(marker);
    expect(yield* f.sink.latestSequence({ threadId })).toBe(head);
    yield* Deferred.succeed(release, undefined);
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(fixture.readers()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      outcome: "stale",
      reason: "resume_discarded_event_history_incomplete",
      replayed: true,
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});
it.effect("pruning after registration high water discards replay at or below that water", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const subscribe = yield* makeGate;
    const registered = yield* makeGate;
    fixture.beforeSubscription(subscribe.hold);
    fixture.afterRegistration(registered.hold);
    yield* f.service.execute(scope, f.input);
    yield* subscribe.entered;
    yield* f.complete();
    const marker = yield* f.stop();
    yield* f.tick();
    const head = yield* f.sink.latestSequence({ threadId });
    yield* subscribe.release;
    yield* registered.entered;
    expect(fixture.registrationHighWater()).toBe(head);
    expect(marker).toBeLessThanOrEqual(head);
    expect(yield* pruneEventLogLikeUpstream(head)).toContain(marker);
    yield* registered.release;
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(fixture.readers()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      outcome: "stale",
      reason: "resume_discarded_event_history_incomplete",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect.each(["before storage read", "after collection"] as const)(
  "pruning during finite replay %s is checked before processing or cursor advance",
  (stage) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      const subscribe = yield* makeGate;
      const replaying = yield* makeGate;
      fixture.beforeSubscription(subscribe.hold);
      if (stage === "before storage read") fixture.beforeReplay(replaying.hold);
      else fixture.afterReplay(replaying.hold);
      yield* f.service.execute(scope, f.input);
      yield* subscribe.entered;
      yield* f.complete();
      const marker = yield* f.stop();
      yield* f.tick();
      const head = yield* f.sink.latestSequence({ threadId });
      yield* subscribe.release;
      yield* replaying.entered;
      expect(yield* pruneEventLogLikeUpstream(head)).toContain(marker);
      yield* replaying.release;
      yield* fixture.waitClosed;
      expect(fixture.starts()).toBe(0);
      expect(fixture.readers()).toBe(0);
      // Even a collected Stop is processed only after the post-read completeness proof.
      expect(yield* f.receipt()).toMatchObject({
        outcome: "stale",
        reason: "resume_discarded_event_history_incomplete",
      });
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect("a buffered live Stop missing from the later sweep cannot authorize resume", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const registered = yield* makeGate;
    const consuming = yield* makeGate;
    fixture.afterRegistration(registered.hold);
    yield* f.service.execute(scope, f.input);
    yield* registered.entered;
    fixture.beforeConsume(consuming.hold);
    yield* registered.release;
    yield* f.complete();
    yield* consuming.entered;
    const marker = yield* f.stop();
    yield* f.tick();
    expect(yield* pruneEventLogLikeUpstream(yield* f.sink.latestSequence({ threadId }))).toContain(
      marker,
    );
    yield* consuming.release;
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(fixture.readers()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      outcome: "stale",
      reason: "resume_discarded_event_history_incomplete",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("a pruning boundary equal to the original cursor allows complete replay", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const cursor = yield* f.sink.latestSequence({ threadId });
    yield* pruneEventLogLikeUpstream(cursor);
    yield* f.service.execute(scope, f.input);
    const mark = yield* f.complete();
    yield* f.nextStart(mark);
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(1);
    expect(yield* f.receipt()).toMatchObject({ outcome: "accepted" });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("an unchanged thread high water needs no replay despite a later global boundary", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const native = yield* makeGate;
    yield* f.service.execute(scope, f.input);
    fixture.afterNextReadEffect(native.hold);
    const mark = yield* f.complete();
    yield* native.entered;
    const head = yield* f.sink.latestSequence({ threadId });
    yield* f.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("other"),
      threadId: ThreadId.make("other"),
      projectId: ProjectId.make("project"),
      title: "Other",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const globalHead = yield* f.sink.latestSequence();
    expect(globalHead).toBeGreaterThan(head);
    yield* pruneEventLogLikeUpstream(globalHead);
    expect(yield* f.sink.latestSequence({ threadId })).toBe(head);
    yield* native.release;
    yield* f.nextStart(mark);
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("the second sweep catches history pruned during the fresh native read", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const native = yield* makeGate;
    yield* f.service.execute(scope, f.input);
    fixture.afterNextReadEffect(native.hold);
    yield* f.complete();
    yield* native.entered;
    const marker = yield* f.stop();
    yield* f.tick();
    expect(yield* pruneEventLogLikeUpstream(yield* f.sink.latestSequence({ threadId }))).toContain(
      marker,
    );
    yield* native.release;
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      reason: "resume_discarded_event_history_incomplete",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("a regressed high water discards intent rather than assuming no new events", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const consuming = yield* makeGate;
    const cursor = yield* f.sink.latestSequence({ threadId });
    fixture.beforeConsume(consuming.hold);
    yield* f.service.execute(scope, f.input);
    yield* f.complete();
    yield* consuming.entered;
    const sql = yield* SqlClient.SqlClient;
    // Deliberately model an out-of-band reset; normal pruning retains stream heads.
    yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${threadId} AND sequence >= ${cursor}`;
    expect(yield* f.sink.latestSequence({ threadId })).toBeLessThan(cursor);
    yield* consuming.release;
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      reason: "resume_discarded_event_history_incomplete",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect.each(["pre-read", "post-read"] as const)(
  "%s boundary failure disposes intent",
  (stage) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      const reading = yield* makeGate;
      if (stage === "pre-read") fixture.beforeConsume(reading.hold);
      else fixture.beforeReplay(reading.hold);
      yield* f.service.execute(scope, f.input);
      yield* f.complete();
      yield* reading.entered;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE orchestration_v2_projection_metadata`;
      yield* reading.release;
      yield* fixture.waitClosed;
      expect(fixture.starts()).toBe(0);
      expect(fixture.readers()).toBe(0);
      expect(yield* f.receipt()).toMatchObject({
        reason: "resume_discarded_event_subscription_failed",
      });
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each(["pruned", "boundary unavailable"] as const)(
  "%s history after an unknown start preserves uncertainty and never resends",
  (change) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      yield* f.service.execute(scope, f.input);
      fixture.lose(true);
      const mark = yield* f.complete();
      yield* f.nextStart(mark);
      expect(yield* f.receipt()).toMatchObject({ outcome: "unknown" });
      const consuming = yield* makeGate;
      fixture.beforeConsume(consuming.hold);
      yield* f.tick();
      yield* consuming.entered;
      // A buffered post-start event may already have been swept. Add a later head so
      // this evaluation must prove a nonempty interval, including the failing read.
      yield* f.tick();
      if (change === "pruned") {
        yield* pruneEventLogLikeUpstream(yield* f.sink.latestSequence({ threadId }));
      } else {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE orchestration_v2_projection_metadata`;
      }
      yield* consuming.release;
      yield* fixture.waitClosed;
      expect(yield* f.receipt()).toMatchObject({
        outcome: "unknown",
        reason:
          change === "pruned"
            ? "resume_discarded_event_history_incomplete"
            : "resume_discarded_event_subscription_failed",
      });
      expect(yield* f.receipt({ ...f.input, clientRequestId: "new-key" })).toMatchObject({
        outcome: "unknown",
        reason: "prior_mutation_unresolved",
      });
      if (change === "pruned") yield* f.tick();
      expect(fixture.starts()).toBe(1);
      expect(fixture.readers()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each(["paused", "blocked"] as const)(
  "arms %s self-resume without native mutation and starts once at idle",
  (status) => {
    const fixture = fixtureLayer(status);
    return Effect.gen(function* () {
      const f = yield* setup;
      const state = yield* f.orchestrator.getThreadProjection(threadId);
      expect((yield* f.orchestrator.getThreadShell(threadId))?.activeRunId).toBe(f.owner.id);
      expect(state.runs[0]?.providerThreadId).toBe(f.provider.id);
      // Closing an invocation scope must not close the application's listener.
      expect(yield* Effect.scoped(f.service.execute(scope, f.input))).toMatchObject({
        outcome: "busy",
        reason: "resume_armed_session_local_until_idle",
      });
      expect(fixture.mutations()).toBe(0);
      expect((yield* f.orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
      const mark = yield* f.complete();
      expect(Option.isSome(yield* f.nextStart(mark))).toBe(true);
      expect((yield* f.orchestrator.getThreadProjection(threadId)).runs).toHaveLength(2);
      yield* fixture.waitClosed;
      expect(fixture.readers()).toBe(0);
      expect(yield* f.receipt()).toMatchObject({ outcome: "accepted", replayed: true });
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each(["pause", "clear", "replace", "resume"] as const)(
  "a later %s disposes the previous key, even with unchanged state",
  (action) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      yield* f.service.execute(scope, f.input);
      const newer = {
        ...f.input,
        action,
        clientRequestId: "newer",
        ...(action === "replace" ? { objective: "Complete the assigned project" } : {}),
      };
      yield* f.service.execute(scope, newer);
      yield* fixture.waitClosed;
      expect(yield* f.receipt()).toMatchObject({
        outcome: "stale",
        reason: "resume_discarded_control_superseded",
        replayed: true,
      });
      const mark = yield* f.complete();
      if (action === "resume") {
        yield* f.nextStart(mark);
        yield* fixture.waitClosed;
        expect(fixture.starts()).toBe(1);
      } else expect(fixture.starts()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each(["failed", "cancelled", "interrupted", "rolled_back"] as const)(
  "disposes a caller ending %s",
  (status) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      yield* f.service.execute(scope, f.input);
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("end"),
            type: "run.updated",
            threadId,
            runId: f.owner.id,
            occurredAt: f.now,
            payload: { ...f.owner, status, completedAt: f.now },
          },
        ],
      });
      yield* fixture.waitClosed;
      expect(yield* f.receipt()).toMatchObject({
        outcome: "stale",
        reason: "resume_discarded_caller_did_not_complete",
      });
      expect(fixture.starts()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each([
  "binding",
  "session",
  "credential",
  "retirement",
  "runtime",
  "archive",
  "owner",
  "stop",
] as const)("disposes on %s and releases the listener", (change) => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    if (change === "credential" || change === "retirement" || change === "runtime") {
      if (change === "credential") fixture.detach();
      else if (change === "runtime") fixture.replaceRuntime();
      else fixture.stop();
      yield* f.tick();
    } else if (change === "binding" || change === "session") {
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("changed"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: f.now,
            payload: {
              ...f.provider,
              providerSessionId:
                change === "session" ? ProviderSessionId.make("different") : sessionId,
              nativeThreadRef: {
                driver: adapter.driver,
                nativeId: "different",
                strength: "strong",
              },
            },
          },
        ],
      });
    } else if (change === "owner") {
      yield* f.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("new-owner"),
        messageId: MessageId.make("new-owner"),
        threadId,
        text: "Different owner instruction",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      });
    } else if (change === "stop") {
      yield* f.orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: f.owner.id,
      });
    } else {
      const thread = (yield* f.orchestrator.getThreadProjection(threadId)).thread;
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("archive"),
            type: "thread.archived",
            threadId,
            occurredAt: f.now,
            payload: { ...thread, archivedAt: f.now },
          },
        ],
      });
    }
    yield* fixture.waitClosed;
    expect(fixture.readers()).toBe(0);
    expect(fixture.starts()).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect(
  "waits for session idle after caller completion and still rejects direct ended-caller mutations",
  () => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      const session = {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        cwd: process.cwd(),
        model: "test",
        capabilities: CodexProviderCapabilities,
        createdAt: f.now,
        updatedAt: f.now,
        lastError: null,
      };
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("session-running"),
            type: "provider-session.attached",
            threadId,
            occurredAt: f.now,
            payload: { ...session, status: "running" },
          },
        ],
      });
      yield* f.service.execute(scope, f.input);
      const mark = yield* f.complete();
      yield* fixture.waitCapture;
      expect(fixture.starts()).toBe(0);
      expect(
        yield* f.service
          .execute(scope, { ...f.input, clientRequestId: "direct-ended" })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "parent_not_active" });
      yield* f.sink.write({
        events: [
          {
            id: EventId.make("session-ready"),
            type: "provider-session.updated",
            threadId,
            occurredAt: f.now,
            payload: { ...session, status: "ready" },
          },
        ],
      });
      yield* f.nextStart(mark);
      yield* fixture.waitClosed;
      expect(fixture.starts()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect.each(["active", "changed", "missing"] as const)(
  "fresh native %s state determines consumption",
  (change) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      yield* f.service.execute(scope, f.input);
      fixture.goal(
        change === "missing"
          ? null
          : {
              objective:
                change === "changed" ? "Different objective" : "Complete the assigned project",
              status: "active",
              tokensUsed: 42,
            },
      );
      yield* f.complete();
      yield* fixture.waitClosed;
      expect(fixture.starts()).toBe(0);
      expect(yield* f.receipt()).toMatchObject({
        outcome: change === "active" ? "observed" : "stale",
        reason:
          change === "active" ? "resume_satisfied_by_native_read" : "resume_discarded_goal_changed",
      });
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect("unknown starts are observed under the original request without resend", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    fixture.lose(true);
    const mark = yield* f.complete();
    yield* f.nextStart(mark);
    // Receipt query serializes behind consumption and reconciles the same exact command.
    expect(yield* f.receipt()).toMatchObject({ outcome: "unknown" });
    fixture.lose(false);
    yield* f.tick();
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(1);
    expect(fixture.observations()).toBeGreaterThan(0);
    expect(yield* f.receipt()).toMatchObject({ outcome: "accepted" });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("a racing owner admission cannot bypass the real guard", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    const message = (yield* f.orchestrator.getThreadProjection(threadId)).messages[0]!;
    const raced = {
      ...f.owner,
      id: RunId.make("racing-owner"),
      ordinal: 2,
      userMessageId: MessageId.make("racing-owner"),
    };
    fixture.beforeStart(
      f.sink
        .write({
          events: [
            {
              id: EventId.make("racing-owner-run"),
              type: "run.created",
              threadId,
              runId: raced.id,
              occurredAt: f.now,
              payload: raced,
            },
            {
              id: EventId.make("racing-owner-message"),
              type: "message.updated",
              threadId,
              runId: raced.id,
              occurredAt: f.now,
              payload: { ...message, id: raced.userMessageId, runId: raced.id },
            },
          ],
        })
        .pipe(Effect.orDie, Effect.asVoid),
    );
    yield* f.complete();
    yield* fixture.waitAttempt;
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(1);
    expect(
      (yield* f.orchestrator.getThreadProjection(threadId)).runs.filter((run) =>
        run.userMessageId.startsWith("goal:"),
      ),
    ).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

const resumeAfterResultWake = (kind: "background_task" | "command") => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    const message = (yield* f.orchestrator.getThreadProjection(threadId)).messages[0]!;
    const wake = {
      ...f.owner,
      id: RunId.make("result-wake"),
      ordinal: 2,
      userMessageId: MessageId.make("result-wake"),
    };
    yield* f.sink.write({
      events: [
        {
          id: EventId.make("wake-run"),
          type: "run.created",
          threadId,
          runId: wake.id,
          occurredAt: f.now,
          payload: wake,
        },
        {
          id: EventId.make("wake-message"),
          type: "message.updated",
          threadId,
          runId: wake.id,
          occurredAt: f.now,
          payload: {
            ...message,
            id: wake.userMessageId,
            runId: wake.id,
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind },
              outcome: "completed",
              summary: "Result",
            },
          },
        },
      ],
    });
    yield* f.complete();
    expect(
      yield* Effect.raceFirst(
        fixture.waitCapture.pipe(Effect.as("captured")),
        fixture.waitClosed.pipe(Effect.as("closed")),
      ),
    ).toBe("captured");
    expect(fixture.starts()).toBe(0);
    const mark = yield* f.sink.latestSequence({ threadId });
    yield* f.sink.write({
      events: [
        {
          id: EventId.make("wake-complete"),
          type: "run.updated",
          threadId,
          runId: wake.id,
          occurredAt: f.now,
          payload: { ...wake, status: "completed", completedAt: f.now },
        },
      ],
    });
    yield* f.nextStart(mark);
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
};
it.effect.each(["background_task", "command"] as const)(
  "persisted server %s result wakes preserve the intent through their own run",
  resumeAfterResultWake,
);

it.effect("duplicate requests and terminal updates produce one correlated start", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const armed = yield* f.service.execute(scope, f.input);
    expect(yield* f.service.execute(scope, f.input)).toEqual({ ...armed, replayed: true });
    expect(
      yield* f.service.execute(scope, { ...f.input, action: "pause" }).pipe(Effect.flip),
    ).toMatchObject({ code: "invalid_request" });
    const mark = yield* f.complete();
    yield* f.sink.write({
      events: [
        {
          id: EventId.make("completed-again"),
          type: "run.updated",
          threadId,
          runId: f.owner.id,
          occurredAt: f.now,
          payload: { ...f.owner, status: "completed", completedAt: f.now },
        },
      ],
    });
    yield* f.nextStart(mark);
    yield* fixture.waitClosed;
    yield* f.tick();
    expect(
      (yield* f.orchestrator.getThreadProjection(threadId)).runs.filter((run) =>
        run.userMessageId.startsWith("goal:"),
      ),
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("application scope closure releases a still-armed subscription", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    yield* f.tick();
    yield* fixture.waitCapture;
    expect(fixture.readers()).toBe(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(fixture.layer),
    Effect.tap(
      Effect.sync(() => {
        expect(fixture.readers()).toBe(0);
        expect(fixture.starts()).toBe(0);
      }),
    ),
  );
});

it.effect.each([
  { via: "direct", lostAt: 0 },
  { via: "event", lostAt: 1 },
  { via: "public read", lostAt: 1 },
  { via: "public read", lostAt: 3 },
])(
  "caps proved rejections at three attempts via $via (lost attempt $lostAt)",
  ({ via, lostAt }) => {
    const fixture = fixtureLayer();
    return Effect.gen(function* () {
      const f = yield* setup;
      yield* f.service.execute(scope, f.input);
      // Persist a proved no-effect refusal at the admission boundary. The actual start
      // service and guard read the real immutable command receipt on every attempt.
      fixture.beforeStart((input) =>
        f.sink
          .commitRejectedCommand({
            commandId: CommandId.make(`goal:${input.requestId}`),
            threadId,
            commandType: "message.dispatch",
            rejectedAt: f.now,
            error: "synthetic no-effect refusal",
          })
          .pipe(Effect.orDie, Effect.asVoid),
      );
      for (let attempt = 1; attempt <= 3; attempt++) {
        fixture.lose(attempt === lostAt);
        if (attempt === 1) yield* f.complete();
        else yield* f.tick();
        yield* fixture.waitAttempt;
        const receipt = yield* f.receipt();
        if (attempt === lostAt) {
          expect(receipt.outcome).toBe("unknown");
          fixture.lose(false);
          if (via === "public read") {
            const mark = yield* f.sink.latestSequence({ threadId });
            expect(yield* f.receipt({ action: "read" })).toMatchObject({ outcome: "observed" });
            expect(yield* f.sink.latestSequence({ threadId })).toBe(mark);
          } else {
            yield* f.tick();
            yield* fixture.waitObservation;
          }
        }
        if (attempt < 3) {
          expect(yield* f.receipt()).toMatchObject({
            outcome: "busy",
            reason: "resume_armed_session_local_until_idle",
          });
        }
        expect(fixture.starts()).toBe(attempt);
      }
      expect(yield* f.receipt()).toMatchObject({
        outcome: "stale",
        reason: "resume_discarded_dispatch_attempts_exhausted",
      });
      yield* fixture.waitClosed;
      expect(fixture.readers()).toBe(0);
      expect(fixture.starts()).toBe(3);
      expect(fixture.observations()).toBe(lostAt === 0 ? 0 : 1);
    }).pipe(Effect.scoped, Effect.provide(fixture.layer));
  },
);

it.effect("captured capability and mode ceilings remain enforced after the caller ends", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const invocation = { ...scope, capabilities: new Set(scope.capabilities) };
    yield* f.service.execute(invocation, f.input);
    invocation.capabilities.clear();
    yield* f.complete();
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      reason: "resume_discarded_binding_or_access_changed",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("a deferred start cannot exceed its captured runtime mode", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    const thread = (yield* f.orchestrator.getThreadProjection(threadId)).thread;
    yield* f.sink.write({
      events: [
        {
          id: EventId.make("lower-mode"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: f.now,
          payload: { ...thread, runtimeMode: "auto" },
        },
      ],
    });
    yield* f.service.execute(scope, f.input);
    yield* f.sink.write({
      events: [
        {
          id: EventId.make("raise-mode"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: f.now,
          payload: thread,
        },
      ],
    });
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      reason: "resume_discarded_binding_or_access_changed",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

it.effect("attachment loss during the fresh native read disposes without admission", () => {
  const fixture = fixtureLayer();
  return Effect.gen(function* () {
    const f = yield* setup;
    yield* f.service.execute(scope, f.input);
    fixture.afterNextRead(fixture.detach);
    yield* f.complete();
    yield* fixture.waitClosed;
    expect(fixture.starts()).toBe(0);
    expect(yield* f.receipt()).toMatchObject({
      reason: "resume_discarded_binding_or_access_changed",
    });
  }).pipe(Effect.scoped, Effect.provide(fixture.layer));
});

describe("goal notification steering", () => {
  it.effect.each(["stopped", "missing-target", "unknown-native-outcome"] as const)(
    "goal notification steering retains %s delivery evidence",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = workModeFixture();
        const providerThread = {
          ...fixture.providerThreads[0]!,
          goal: { objective: "Finish the delegated work", status: "active" as const },
        };
        const providerTurn = { ...fixture.providerTurns[0]!, status: "running" as const };
        const run = { ...fixture.runs[0]!, status: "running" as const };
        const message = {
          ...fixture.messages[0]!,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          notification: {
            source: { kind: "delegated_task" as const, taskIds: [NodeId.make("child-task")] },
            outcome: "completed" as const,
            summary: "Child finished",
          },
        };
        let nativeCalls = 0;
        // Only steerTurn is exercised; every other runtime port remains outside this fixture.
        const runtime = {
          steerTurn: () =>
            Effect.suspend(() => {
              nativeCalls += 1;
              return Effect.fail(
                new ProviderAdapterSteerRunError({
                  driver: providerThread.driver,
                  providerThreadId: providerThread.id,
                  providerTurnId: providerTurn.id,
                  cause: "native response unavailable",
                }),
              );
            }),
        } as unknown as ProviderAdapterSessionRuntime;
        const projections = Layer.mock(Projections.ProjectionStoreV2)({
          getProviderControlContext: () =>
            Effect.succeed({
              providerThread: scenario === "missing-target" ? undefined : providerThread,
              providerTurn,
              run,
              message,
              attempt: undefined,
            }),
          getThreadRecords: () =>
            Effect.succeed({
              ...fixture,
              messages: [message],
              turnItems:
                scenario === "stopped"
                  ? [
                      {
                        id: TurnItemId.make("stop-before-notification"),
                        threadId: fixture.thread.id,
                        runId: run.id,
                        nodeId: run.rootNodeId,
                        providerThreadId: providerThread.id,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 1,
                        status: "completed",
                        title: "Interrupt requested",
                        startedAt: fixture.thread.createdAt,
                        completedAt: fixture.thread.createdAt,
                        updatedAt: fixture.thread.createdAt,
                        type: "run_interrupt_request",
                        message: "User requested Stop",
                      },
                    ]
                  : [],
            }),
        });
        const sessions = Layer.mock(Sessions.ProviderSessionManagerV2)({
          get: () => Effect.succeedSome(runtime),
        });
        const sink = Layer.mock(EventSink.EventSinkV2)({
          supersededTerminalTrace: SupersededTerminalTrace.make(),
          hasAttributedRuntimeStop: () => Effect.succeed(false),
        });
        const result = yield* Effect.gen(function* () {
          const controls = yield* Controls.ProviderTurnControlServiceV2;
          return yield* controls
            .steer({
              threadId: fixture.thread.id,
              providerSessionId: providerThread.providerSessionId!,
              providerThreadId: providerThread.id,
              providerTurnId: providerTurn.id,
              messageId: message.id,
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            Controls.layer.pipe(
              Layer.provide([projections, sessions, sink, McpAppModelContext.layerEmpty]),
            ),
          ),
        );
        expect(nativeCalls).toBe(scenario === "unknown-native-outcome" ? 1 : 0);
        expect(
          scenario === "unknown-native-outcome"
            ? isGoalNotificationDeliveryUnknown(result.cause)
            : isGoalNotificationNotDelivered(result.cause),
        ).toBe(true);
      }),
  );
});

describe("goal start dispatch", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "test" };
  const adapter = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("The durable-dispatch fixture never starts a provider"),
  } as ProviderAdapterShape;
  const database = Sqlite.layerMemory;
  const runtime = Replay.layerWithRegistry(
    { name: "goal-start-dispatch" },
    Registry.layerFromAdapters([adapter]),
    {
      databaseLayer: database,
      runEffectWorker: false,
      serverConfigLayer: ServerConfig.layerTest(process.cwd(), {
        prefix: "goal-resume-replay-",
      }).pipe(Layer.provide(NodeServices.layer), Layer.orDie),
    },
  );
  const threadId = ThreadId.make("goal-thread");
  function layer(lostAck = false) {
    const threads = Layer.effect(
      Threads.ThreadManagementService,
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        return Threads.ThreadManagementService.of({
          getThreadRecords: orchestrator.getThreadRecords,
          dispatch: (command) =>
            orchestrator.dispatch(command).pipe(
              Effect.filterOrFail(
                () => !lostAck,
                () =>
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "synthetic lost acknowledgement",
                  }),
              ),
            ),
        } as Threads.ThreadManagementService["Service"]);
      }),
    ).pipe(Layer.provide(runtime));
    return GoalStart.layer.pipe(
      Layer.provide(threads),
      Layer.provideMerge(runtime),
      Layer.provideMerge(database),
    );
  }
  const createThread = (id = threadId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId: ProjectId.make("project"),
        title: "Goal",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      return (yield* orchestrator.getThreadProjection(id)).thread;
    });
  const create = createThread();

  const completedChild = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("goal-parent");
    const taskId = NodeId.make("original-task");
    yield* createThread(parentThreadId);
    const child = yield* create;
    for (const id of [parentThreadId, threadId]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`setup:${id}`),
        messageId: MessageId.make(`setup:${id}`),
        threadId: id,
        text: "Setup",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(id)).runs[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`completed:${id}`),
            type: "run.updated",
            threadId: id,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
    }
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* sink.write({
      events: [
        {
          id: EventId.make("child-lineage"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...child,
            lineage: {
              parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
          },
        },
        {
          id: EventId.make("original-task"),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          nodeId: taskId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId: parentThreadId,
            runId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            origin: "app_owned",
            createdBy: "agent",
            driver: adapter.driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: threadId,
            nativeTaskRef: null,
            prompt: "Setup",
            title: null,
            model: null,
            completionWake: "always",
            completionDelivery: { state: "acknowledged", observedByRunId: parentRun.id },
            status: "completed",
            result: "Setup finished",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    return { thread: (yield* orchestrator.getThreadProjection(threadId)).thread, parentThreadId };
  });

  it.effect("parent resumes a completed child and replays the owned run across completion", () =>
    Effect.gen(function* () {
      const { thread, parentThreadId } = yield* completedChild;
      const service = yield* GoalStart.GoalStartDispatch;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const guard = yield* service.capture(threadId);
      expect(guard).not.toBeNull();
      const input = {
        thread,
        guard: guard!,
        requestId: "parent-resume",
        senderThreadId: parentThreadId,
        text: "/goal resume",
      };
      const first = yield* service.start(input);
      const sql = yield* SqlClient.SqlClient;
      const [tail] = yield* sql<{
        stream_id: string;
      }>`SELECT e.stream_id FROM orchestration_command_receipts r
      JOIN orchestration_events e ON e.sequence = r.result_sequence WHERE r.command_id = 'goal:parent-resume'`;
      expect(tail?.stream_id).toBe(parentThreadId);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs.find(
        (r) => r.userMessageId === MessageId.make("goal:parent-resume"),
      )!;
      expect(run.delegatedTaskId).toBeDefined();
      expect(first).toMatchObject({ outcome: "accepted", runId: run.id });
      expect(yield* service.start(input)).toEqual(first);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("resume-completed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      expect(yield* service.observe(threadId, input.requestId)).toEqual(first);
      expect(yield* service.start(input)).toEqual(first);
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(2);
      expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect.each([
    "foreign-stream",
    "foreign-kind",
    "missing-companion",
    "duplicate-companion",
    "task-child",
    "task-id",
    "parent-run",
    "target-run",
    "sender",
    "message",
    "birth",
    "receipt-target",
    "receipt-tail",
    "duplicate-run",
  ] as const)("resume correlation rejects %s evidence", (change) =>
    Effect.gen(function* () {
      const { thread, parentThreadId } = yield* completedChild;
      const service = yield* GoalStart.GoalStartDispatch;
      const guard = yield* service.capture(threadId);
      const requestId = "guarded-resume";
      const first = yield* service.start({
        thread,
        guard: guard!,
        requestId,
        senderThreadId: parentThreadId,
        text: "/goal resume",
      });
      expect(first.outcome).toBe("accepted");
      const commandId = CommandId.make(`goal:${requestId}`);
      const sql = yield* SqlClient.SqlClient;
      if (change === "foreign-stream")
        yield* sql`UPDATE orchestration_events SET stream_id = 'unrelated' WHERE command_id = ${commandId} AND stream_id = ${parentThreadId}`;
      else if (change === "foreign-kind")
        yield* sql`UPDATE orchestration_events SET event_type = 'thread.metadata-updated' WHERE command_id = ${commandId} AND event_type = 'subagent.updated'`;
      else if (change === "missing-companion")
        yield* sql`DELETE FROM orchestration_events WHERE command_id = ${commandId} AND event_type = 'node.updated' AND stream_id = ${parentThreadId}`;
      else if (change === "duplicate-companion")
        yield* sql`UPDATE orchestration_events SET event_type = 'node.updated' WHERE command_id = ${commandId} AND event_type = 'subagent.updated'`;
      else if (change === "receipt-target")
        yield* sql`UPDATE orchestration_command_receipts SET aggregate_id = 'unrelated' WHERE command_id = ${commandId}`;
      else if (change === "receipt-tail")
        yield* sql`UPDATE orchestration_command_receipts SET result_sequence = 999999 WHERE command_id = ${commandId}`;
      else if (change === "duplicate-run")
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,provider_instance_id,provider_thread_id,status,requested_at,completed_at,payload_json)
      SELECT 'duplicate',thread_id,ordinal+1,provider,provider_instance_id,provider_thread_id,status,requested_at,completed_at,json_set(payload_json,'$.id','duplicate','$.ordinal',ordinal+1)
      FROM orchestration_v2_projection_runs WHERE run_id=${first.runId!}`;
      else {
        const [eventType, field] = {
          "task-child": ["subagent.updated", "$.childThreadId"],
          "task-id": ["subagent.updated", "$.id"],
          "parent-run": ["subagent.updated", "$.runId"],
          "target-run": ["run.updated", "$.delegatedTaskId"],
          sender: ["message.updated", "$.senderThreadId"],
          message: ["message.updated", "$.id"],
          birth: ["run.created", "$.userMessageId"],
        }[change]!;
        yield* sql`UPDATE orchestration_events SET payload_json = json_set(payload_json, ${field}, 'unrelated') WHERE command_id = ${commandId} AND event_type = ${eventType}`;
      }
      expect(yield* service.observe(threadId, requestId)).toMatchObject({ outcome: "unknown" });
      const query = yield* makeCommandObservationQuery().pipe(Effect.provide(Projections.layer));
      const observation = yield* query.observe({
        threadId,
        commandId,
        messageId: MessageId.make(commandId),
      });
      expect(observation.correlation).toBe(
        change === "duplicate-run"
          ? "ambiguous"
          : change === "receipt-tail"
            ? "missing"
            : "mismatched",
      );
      expect(observation.turn).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );
  it.effect.each([false, true])("idle resume uses one durable run with lostAck=%s", (lostAck) =>
    Effect.gen(function* () {
      const thread = yield* create;
      const service = yield* GoalStart.GoalStartDispatch;
      const guard = yield* service.capture(threadId);
      expect(guard).not.toBeNull();
      const input = { thread, guard: guard!, requestId: "stable-key", text: "/goal resume" };
      const first = yield* service.start(input);
      expect(first.outcome).toBe("accepted");
      expect(yield* service.start(input)).toEqual(first);
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      expect(projection.runs).toHaveLength(1);
      expect(projection.messages).toHaveLength(1);
      expect(projection.messages[0]?.text).toBe("/goal resume");
    }).pipe(Effect.scoped, Effect.provide(layer(lostAck))),
  );

  it.effect("an intervening run rejects resume instead of queuing it", () =>
    Effect.gen(function* () {
      const thread = yield* create;
      const service = yield* GoalStart.GoalStartDispatch;
      const guard = yield* service.capture(threadId);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("other"),
        messageId: MessageId.make("other"),
        threadId,
        text: "Owner work",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      expect(
        yield* service.start({ thread, guard: guard!, requestId: "resume", text: "/goal resume" }),
      ).toMatchObject({ reason: "dispatch_rejected" });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );
});

describe("a Codex goal whose account hits its usage limit", () => {
  type Server = Effect.Success<ReturnType<typeof Failover.makeServer>>;
  type Projection = Effect.Success<ReturnType<typeof Failover.awaitThread>>;
  const goalOf = (projection: Projection) =>
    projection.providerThreads.find((row) => row.id === projection.thread.activeProviderThreadId)
      ?.goal?.status;
  /** Jones's continuity guard stopping the goal's own turn. */
  const continuityHolds = (projection: Projection) =>
    projection.turnItems.filter((item) =>
      JSON.stringify(item).includes("Goal continuity requires recovery"),
    );
  /** Turns Codex started by itself for the goal, by account. */
  const goalTurns = (server: Server) =>
    server.traces.pipe(
      Effect.map((rows) =>
        rows.flatMap((row) => (row.method === "synthetic/goal-turn" ? [row.instance] : [])),
      ),
    );
  /** The owner's pause, through the live Codex session. */
  const pauseGoal = (projection: Projection) =>
    Effect.gen(function* () {
      const sessions = yield* Sessions.ProviderSessionManagerV2;
      const providerThread = projection.providerThreads.find(
        (row) => row.id === projection.thread.activeProviderThreadId,
      )!;
      const runtime = Option.getOrThrow(yield* sessions.get(providerThread.providerSessionId!));
      return yield* runtime.controlGoal!({
        providerThread,
        action: "pause",
        revalidate: Effect.succeed(true),
      });
    });
  const saysStopped = (projection: Projection) =>
    projection.turnItems.filter(
      (item) => item.type === "system_notice" && item.title === "Goal still stopped",
    ).length;
  const movesToB = { A: "--hold --goal", B: "--outcome success" };

  it.live.each([
    ["before", ""],
    ["right after", " --goal-limit late"],
  ] as const)("goes on by itself when Codex reports the limit %s the turn ends", ([when, late]) =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer(`goal-moves-${when.slice(0, 5)}`, {
        ...movesToB,
        A: `${movesToB.A}${late}`,
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* Failover.awaitHeldOn("A");
          yield* server.release(nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
          );
        }),
      );
      // A restart has nothing left to continue.
      const after = yield* server.run(Failover.awaitThread(Failover.isIdle));
      expect(goalOf(after)).toBe("complete");
      expect(after.thread.modelSelection).toEqual(Failover.selectionOn("B"));
      expect(Failover.describeRuns(after)).toEqual(["ORIGINAL@A failed", "CONTINUE@B completed"]);
      expect(continuityHolds(after)).toEqual([]);
      expect(yield* goalTurns(server)).toEqual(["B"]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("stays paused, and the thread stays put, when the owner paused it first", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-paused", movesToB);
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId, projection } = yield* Failover.awaitHeldOn("A");
          expect(yield* pauseGoal(projection)).toMatchObject({ outcome: "applied" });
          yield* server.release(nativeTurnId);
          expect(goalOf(yield* Failover.awaitThread(Failover.isIdle))).toBe("paused");
        }),
      );
      expect(goalOf(yield* server.run(Failover.awaitThread(Failover.isIdle)))).toBe("paused");
      expect(yield* goalTurns(server)).toEqual([]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live.each(["Stop", "Pause"] as const)(
    "stays paused after the owner's %s during the continued turn, across a restart",
    (action) =>
      Effect.gen(function* () {
        const server = yield* Failover.makeServer(`goal-${action}`, {
          ...movesToB,
          B: "--outcome success --hold-marker SYNTHETIC_CONTINUATION",
        });
        yield* server.run(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* Failover.send("SYNTHETIC_ORIGINAL");
            const { nativeTurnId } = yield* Failover.awaitHeldOn("A");
            yield* server.release(nativeTurnId);
            const { run, nativeTurnId: heldOnB } = yield* Failover.awaitHeldOn("B");
            const active = yield* Failover.awaitThread(
              (projection) => goalOf(projection) === "active",
            );
            if (action === "Pause") {
              expect(yield* pauseGoal(active)).toMatchObject({ outcome: "applied" });
              yield* server.release(heldOnB);
            } else
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("owner-stop"),
                threadId: Failover.threadId,
                runId: run.id,
              });
            yield* Failover.awaitThread(
              (projection) => Failover.isIdle(projection) && goalOf(projection) === "paused",
            );
          }),
        );
        expect(goalOf(yield* server.run(Failover.awaitThread(Failover.isIdle)))).toBe("paused");
        expect(yield* goalTurns(server)).toEqual([]);
        expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
      }).pipe(Failover.provideFailoverTest),
  );

  /** What Codex was asked about the goal on this account, in order. */
  const goalTrace = (server: Server, account: Failover.Account, method: string) =>
    server.traces.pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          row.method === method && row.instance === account ? [row.status] : [],
        ),
      ),
    );

  it.live.each([
    ["finished", "complete", "complete"],
    ["was paused", "paused", "paused"],
    ["was replaced", "replaced", "usage_limited"],
    ["was edited", "edited", "usage_limited"],
    ["was edited while Codex answered the last check,", "during-read", "usage_limited"],
  ] as const)("is not restarted when it %s just before the restart", ([, change, status]) =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer(`goal-${change}`, {
        A: "--hold --goal",
        B: `--outcome success --goal-change ${change}`,
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* Failover.awaitHeldOn("A");
          yield* server.release(nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 2,
          );
        }),
      );
      const after = yield* server.run(Failover.awaitThread(Failover.isIdle));
      expect(Failover.describeRuns(after)).toEqual(["ORIGINAL@A failed", "CONTINUE@B completed"]);
      expect(goalOf(after)).toBe(status);
      expect(saysStopped(after)).toBe(status === "usage_limited" ? 1 : 0);
      // The change itself is the only thing that happened to the goal on this account.
      expect(yield* goalTrace(server, "B", "synthetic/goal")).toHaveLength(1);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("stays stopped, and says so, when Codex never reported the limit on it", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-limit-unknown", {
        ...movesToB,
        A: `${movesToB.A} --goal-limit never`,
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 2,
          );
        }),
      );
      const after = yield* server.run(Failover.awaitThread(Failover.isIdle));
      expect(goalOf(after)).toBe("usage_limited");
      expect(saysStopped(after)).toBe(1);
      expect(yield* goalTrace(server, "B", "synthetic/goal")).toEqual([]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
    }).pipe(Failover.provideFailoverTest),
  );

  const unreadOnB = {
    A: "--hold --goal",
    B: "--outcome success --goal-unread --hold-marker SYNTHETIC_CONTINUATION",
  };
  it.live("waits for a goal Codex could not read, and continues the thread only once", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-unread", unreadOnB);
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          const { nativeTurnId } = yield* Failover.awaitHeldOn("B");
          expect(yield* goalTrace(server, "B", "synthetic/goal-read")).toContain("unavailable");
          expect(yield* goalTrace(server, "B", "synthetic/goal")).toEqual([]);
          yield* server.release("goal");
          yield* Failover.awaitThread((projection) => goalOf(projection) === "active");
          yield* server.release(nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
          );
        }),
      );
      expect(yield* goalTrace(server, "B", "synthetic/goal")).toEqual(["active", "complete"]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("still restarts it after a server restart, once Codex can read it", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-unread-restart", unreadOnB);
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          yield* server.release((yield* Failover.awaitHeldOn("B")).nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 2,
          );
        }),
      );
      expect(yield* goalTrace(server, "B", "synthetic/goal")).toEqual([]);
      yield* server.release("goal");
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_NEXT");
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
          );
        }),
      );
      expect(yield* goalTrace(server, "B", "synthetic/goal")).toEqual(["active", "complete"]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("still goes on when the next account runs out before it confirms the restart", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-late-reply", {
        A: "--hold --goal",
        B: "--goal-reply after-limit",
        C: "--outcome success",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          yield* Failover.awaitThread(
            (projection) =>
              Failover.isIdle(projection) &&
              projection.runs.length === 3 &&
              projection.runs.at(-1)?.status === "completed",
          );
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
          );
        }),
      );
      const after = yield* server.run(Failover.awaitThread(Failover.isIdle));
      expect(goalOf(after)).toBe("complete");
      expect(yield* goalTurns(server)).toEqual(["C"]);
      expect((yield* server.startedOn("SYNTHETIC_CONTINUATION")).toSorted()).toEqual(["B", "C"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("continues on the next account and reports a failed initial goal restart write", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-insert-lost", movesToB);
      const after = yield* server.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TRIGGER synthetic_save_block BEFORE INSERT ON jones_codex_goal_restarts
            BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          return yield* Failover.awaitThread(
            (projection) =>
              Failover.isIdle(projection) &&
              projection.runs.some((run) => run.status === "completed"),
          );
        }),
      );
      expect(Failover.describeRuns(after)).toEqual(["ORIGINAL@A failed", "CONTINUE@B completed"]);
      expect(saysStopped(after)).toBe(1);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  const blockClaims = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER synthetic_claim_block BEFORE UPDATE ON jones_codex_goal_restarts
      WHEN NEW.continue_run_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`;
  });
  const allowClaims = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER synthetic_claim_block`;
  });

  it.live("is restarted as soon as a restart that could not be saved can be", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-claim-retried", {
        A: "--hold --goal",
        B: "--outcome success --hold-marker SYNTHETIC_CONTINUATION",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* blockClaims;
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          const { nativeTurnId } = yield* Failover.awaitHeldOn("B");
          yield* allowClaims;
          yield* Failover.awaitThread((projection) => goalOf(projection) === "active");
          yield* server.release(nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
          );
        }),
      );
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["B"]);
      expect(yield* goalTurns(server)).toEqual(["B"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("stays stopped, and says so, when its restart could never be saved", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-claim-lost", movesToB);
      yield* server.run(
        Effect.gen(function* () {
          yield* blockClaims;
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 2,
          );
          yield* allowClaims;
        }),
      );
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_NEXT");
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 3,
          );
        }),
      );
      const after = yield* server.run(Failover.awaitThread(Failover.isIdle));
      expect(goalOf(after)).toBe("usage_limited");
      expect(saysStopped(after)).toBe(1);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("is neither restarted nor continued later when its continuation is refused", () =>
    Effect.gen(function* () {
      const hold = yield* makeRestartHold();
      const server = yield* Failover.makeServer(
        "goal-refused-continuation",
        movesToB,
        undefined,
        undefined,
        hold.layer,
      );
      const after = yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId } = yield* Failover.awaitHeldOn("A");
          hold.state.closed = true;
          yield* server.release(nativeTurnId);
          yield* Failover.awaitThread(
            (projection) =>
              projection.runs.length === 2 &&
              (Failover.isIdle(projection) || projection.runs[1]?.queueHeld === true),
          );
          hold.release(Failover.threadId);
          return yield* Failover.awaitThread(Failover.isIdle);
        }),
      );
      expect(Failover.describeRuns(after)).toEqual(["ORIGINAL@A failed", "CONTINUE@B failed"]);
      // B's session never opened, so only the conversation on A has the goal.
      expect(after.providerThreads.flatMap(({ goal }) => (goal ? [goal.status] : []))).toEqual([
        "usage_limited",
      ]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual([]);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("is not restarted by a later message the owner sends on another account", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-other-account", {
        ...unreadOnB,
        D: "--outcome success",
      });
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          yield* server.release((yield* Failover.awaitHeldOn("B")).nativeTurnId);
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 2,
          );
          yield* Failover.send("SYNTHETIC_NEXT", { modelSelection: Failover.selectionOn("D") });
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 3,
          );
        }),
      );
      expect(yield* server.startedOn("SYNTHETIC_NEXT")).toEqual(["D"]);
      expect(yield* goalTrace(server, "D", "synthetic/goal")).toEqual([]);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("is not restarted after the owner's Stop, even when an outage moves the thread on", () =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer(
        "goal-outage",
        {
          A: "--hold-marker SYNTHETIC_ORIGINAL --goal",
          B: "--goal-unread --hold-marker SYNTHETIC_CONTINUATION",
        },
        ["A", "B"],
      );
      yield* server.run(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          yield* server.release((yield* Failover.awaitHeldOn("A")).nativeTurnId);
          const { run } = yield* Failover.awaitHeldOn("B");
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("owner-stop"),
            threadId: Failover.threadId,
            runId: run.id,
          });
          yield* Failover.awaitThread(Failover.isIdle);
        }),
      );
      // B is unavailable for this message, and the thread moves back to A, which can read the goal.
      yield* server.run(
        Effect.gen(function* () {
          yield* Failover.send("SYNTHETIC_NEXT");
          yield* Failover.awaitThread(
            (projection) => Failover.isIdle(projection) && projection.runs.length === 4,
          );
        }),
      );
      const continuedOn = yield* server.startedOn("SYNTHETIC_CONTINUATION");
      expect(continuedOn.toSorted()).toEqual(["A", "B"]);
      expect(yield* goalTrace(server, "A", "synthetic/goal")).toEqual(["active", "usageLimited"]);
      expect(yield* goalTurns(server)).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );

  const onlyA = { A: "--hold-marker SYNTHETIC_ORIGINAL --goal --limit 3" };
  /** Runs A out of usage, asks to resume at the reset, and returns that time. */
  const waitsForReset = (paused: boolean) =>
    Effect.gen(function* () {
      const server = yield* Failover.makeServer("goal-resets", onlyA, ["A"]);
      const resetAt = yield* server.run(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* Failover.send("SYNTHETIC_ORIGINAL");
          const { nativeTurnId, projection, run } = yield* Failover.awaitHeldOn("A");
          if (paused) expect(yield* pauseGoal(projection)).toMatchObject({ outcome: "applied" });
          yield* server.release(nativeTurnId);
          const failed = yield* Failover.awaitThread(Failover.isIdle);
          expect(goalOf(failed)).toBe(paused ? "paused" : "usage_limited");
          const [resetAt] = failed.turnItems.flatMap((item) =>
            item.type === "error" ? [item.failure.resetAt] : [],
          );
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("owner-arms-resume"),
            threadId: Failover.threadId,
            limitRecovery: { runId: run.id, resetAt: resetAt!, autoResume: true },
          });
          return DateTime.makeUnsafe(resetAt!);
        }),
      );
      return { server, resetAt };
    });

  it.live("goes on by itself once its own account's limit resets, after a restart", () =>
    Effect.gen(function* () {
      const { server } = yield* waitsForReset(false);
      const sweep = Layer.fresh(UsageLimitRecoveryWorker.layer);
      const after = yield* server.run(
        Effect.scoped(
          Effect.gen(function* () {
            // Two sweeps race for the same resume.
            yield* Layer.build(
              Layer.merge(sweep, Layer.fresh(sweep)).pipe(
                Layer.provide([Scheduler.layer, ServerSettings.layerTest()]),
              ),
            );
            return yield* Failover.awaitThread(
              (projection) => Failover.isIdle(projection) && goalOf(projection) === "complete",
            );
          }),
        ),
      );
      expect(continuityHolds(after)).toEqual([]);
      expect(yield* goalTurns(server)).toEqual(["A"]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual(["A"]);
    }).pipe(Failover.provideFailoverTest),
  );

  it.live("is not resumed after its own account's limit resets when the owner paused it", () =>
    Effect.gen(function* () {
      const { server, resetAt } = yield* waitsForReset(true);
      const after = yield* server.run(
        Effect.gen(function* () {
          const projections = yield* Projections.ProjectionStoreV2;
          const due = { now: DateTime.add(resetAt, { minutes: 1 }), autoResume: true };
          expect(yield* projections.getLimitRecoveryCandidates({ ...due, snooze: false })).toEqual(
            [],
          );
          return yield* Failover.awaitThread(Failover.isIdle);
        }),
      );
      expect(goalOf(after)).toBe("paused");
      expect(yield* goalTurns(server)).toEqual([]);
      expect(yield* server.startedOn("SYNTHETIC_CONTINUATION")).toEqual([]);
    }).pipe(Failover.provideFailoverTest),
  );
});

describe("command observation reads", () => {
  const threadId = ThreadId.make("thread:observed");
  const layerReplay = Replay.layerWithRegistry(
    { name: "command-observation-reads" },
    Registry.layerFromAdapters([adapter]),
    { databaseLayer: layerReaderDatabase, runEffectWorker: false },
  );
  const layerThreads = Layer.effect(
    Threads.ThreadManagementService,
    Effect.map(Orchestrator.OrchestratorV2, ({ dispatch, getThreadRecords }) =>
      Threads.ThreadManagementService.of({
        dispatch,
        getThreadRecords,
      } as unknown as Threads.ThreadManagementService["Service"]),
    ),
  );
  const layerTest = GoalStart.layer.pipe(
    Layer.provideMerge(layerThreads),
    Layer.provideMerge(layerReplay),
    Layer.provideMerge(Projections.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provideMerge(layerReaderDatabase),
  );

  const createThread = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create"),
      threadId,
      projectId: ProjectId.make("project:observed"),
      title: "Observed",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return (yield* orchestrator.getThreadProjection(threadId)).thread;
  });

  const input = {
    threadId,
    commandId: CommandId.make("command:message"),
    messageId: MessageId.make("message:sent"),
  };
  const send = Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: input.commandId,
      messageId: input.messageId,
      threadId,
      text: "Start the work",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    }),
  );

  it.effect("a goal start reads its own committed dispatch from a reader", () =>
    Effect.gen(function* () {
      const thread = yield* createThread;
      const starts = yield* GoalStart.GoalStartDispatch;
      const guard = yield* starts.capture(threadId);
      const routing = traceSqlRouting();
      const started = yield* routing.trace(
        starts.start({ thread, guard: guard!, requestId: "goal", text: "/goal resume" }),
      );
      assert.equal(started.outcome, "accepted");
      const receiptReads = routing.queries.filter(({ query }) =>
        query.includes("aggregate_id, status, result_sequence FROM orchestration_command_receipts"),
      );
      assert.deepEqual(
        receiptReads.map(({ connection }) => connection),
        ["reader"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "an observation is one reader snapshot, and a dispatch target stays on the writer",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        yield* send;
        const observation = yield* makeCommandObservationQuery();
        const observed = traceSqlRouting();
        const result = yield* observed.trace(observation.observe(input));
        assert.equal(result.commandStatus, "accepted");
        assert.equal(result.correlation, "pending");
        assert.isAbove(observed.queries.length, 5);
        assert.deepEqual(
          new Set(observed.queries.map(({ connection }) => connection)),
          new Set(["reader"]),
        );

        const targeted = traceSqlRouting();
        yield* targeted.trace(observation.getTarget(threadId));
        assert.deepEqual(
          new Set(targeted.queries.map(({ connection }) => connection)),
          new Set(["writer"]),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "an observation inside a write transaction sees that transaction's uncommitted rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createThread;
        yield* send;
        const observation = yield* makeCommandObservationQuery();
        const routing = traceSqlRouting();
        const inside = yield* routing.trace(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE orchestration_command_receipts SET status = 'rejected' WHERE command_id = ${input.commandId}`;
              const result = yield* observation.observe(input);
              yield* sql`UPDATE orchestration_command_receipts SET status = 'accepted' WHERE command_id = ${input.commandId}`;
              return result;
            }),
          ),
        );
        assert.equal(inside.commandStatus, "rejected");
        assert.deepEqual(
          new Set(routing.queries.map(({ connection }) => connection)),
          new Set(["writer"]),
        );
        assert.equal((yield* observation.observe(input)).commandStatus, "accepted");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "the observed turn names the run's latest assistant message through the run index",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        yield* send;
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        const message = (id: string, runId: RunId | null, updated: number, created = updated) => ({
          id: EventId.make(`event:${id}:${updated}:${runId}`),
          type: "message.updated" as const,
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            id: MessageId.make(id),
            threadId,
            runId,
            nodeId: null,
            role: "assistant" as const,
            text: id,
            attachments: [],
            streaming: false,
            createdAt: DateTime.add(now, { seconds: created }),
            updatedAt: DateTime.add(now, { seconds: updated }),
          },
        });
        const otherRun = RunId.make("run:other");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:running"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            message("later-created", run.id, 20, 9),
            // Equal update times keep the first created, whichever was stored first.
            message("answer", run.id, 20, 8),
            message("early", run.id, 5),
            message("other-run", otherRun, 40),
            message("no-run", null, 50),
            // Moved to another run after it was first stored.
            message("moved", run.id, 30),
            message("moved", otherRun, 60),
          ],
        });
        assert.deepEqual(
          yield* sql`SELECT message_id FROM orchestration_v2_projection_messages
        WHERE run_id IS NOT json_extract(payload_json, '$.runId')`,
          [],
        );

        const observation = yield* makeCommandObservationQuery();
        const routing = traceSqlRouting();
        const { correlation, turn } = yield* routing.trace(observation.observe(input));
        assert.equal(correlation, "exact");
        assert.equal(turn?.assistantMessageId, "answer");
        const [read] = routing.queries.filter(({ query }) => query.includes("AS messageId"));
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${read!.query}`, [
          threadId,
          run.id,
        ]);
        assert.include(
          plan.map(({ detail }) => detail).join("\n"),
          "SEARCH orchestration_v2_projection_messages USING INDEX orchestration_v2_projection_messages_run_idx (run_id=?)",
        );
      }).pipe(Effect.provide(layerTest)),
  );
});
