import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  type ProviderSessionId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  CLAUDE_MODEL_SELECTION,
  MULTI_TURN_FIRST_PROMPT,
} from "../../../testkit/fixtures/shared.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { makeRestartAdapter, type RestartAdapterState } from "./testkit.ts";
import { makeQueueHoldStore } from "../orchestration/QueueHoldStore.ts";
import * as RestartPreparation from "../orchestration/RestartPreparation.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { captureExclusiveSource } from "../providerRetirement/exclusiveSource.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);
const layerTest = Layer.merge(layerIdAllocatorWithRandom, NodeServices.layer);

const HELD_OUTPUT = "held-output";
const codex = ProviderDriverKind.make("codex");
const antigravity = ProviderDriverKind.make("antigravity");
const selection = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "synthetic-model",
});
const adapterState = Ref.make<RestartAdapterState>({
  activeTurn: null,
  opened: [],
  started: [],
  closedSessionCount: 0,
  failedReplacementOpen: true,
});

/** A stand-in provider: every turn completes at once, and it can refuse opens or new threads. */
const standIn = (
  state: Ref.Ref<RestartAdapterState>,
  instanceId: string,
  driver: ProviderDriverKind,
  options: {
    readonly pooled?: boolean;
    readonly refuseOpen?: Ref.Ref<boolean>;
    /** The one shared process whose unconfirmed start closes it to new conversations. */
    readonly unconfirmed?: Ref.Ref<ProviderSessionId | null>;
    /** Whether its subagents could outlive a close; each answer is counted in `asked`. */
    readonly working?: { readonly now: Ref.Ref<boolean>; readonly asked: Queue.Queue<boolean> };
    /** Runs when the agent is asked for a conversation, whose answer is then lost. */
    readonly loseConversation?: Effect.Effect<void>;
  } = {},
): ProviderAdapter.ProviderAdapter["Service"] => {
  const adapter = makeRestartAdapter(
    state,
    options.pooled ? CodexProviderCapabilities : undefined,
    ProviderInstanceId.make(instanceId),
    false,
    driver,
  );
  return {
    ...adapter,
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.refuseOpen !== undefined && (yield* Ref.get(options.refuseOpen)))
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: input.providerSessionId,
            cause: "Synthetic provider could not start.",
          });
        const opened = yield* adapter.openSession(input);
        const { unconfirmed, working } = options;
        const { retireThreadForTransfer: _retire, ...closesOnly } = opened;
        const runtime =
          working === undefined
            ? opened
            : {
                ...closesOnly,
                closedProcessesExited: Effect.succeed(true),
                backgroundTasksEndWithProcess: true as const,
                closeMayLeaveWork: Ref.get(working.now).pipe(
                  Effect.tap((value) => Queue.offer(working.asked, value)),
                ),
              };
        if (options.loseConversation !== undefined)
          return {
            ...runtime,
            ensureThread: () =>
              options.loseConversation!.pipe(
                Effect.andThen(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "Synthetic answer was lost.",
                  }),
                ),
              ),
          } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
        if (unconfirmed === undefined) return runtime;
        const refuses = Ref.get(unconfirmed).pipe(
          Effect.map((sessionId) => sessionId === input.providerSessionId),
        );
        return {
          ...runtime,
          refusesNewConversations: refuses,
          ensureThread: (thread) =>
            Effect.gen(function* () {
              if (yield* refuses)
                return yield* new ProviderAdapter.ProviderRuntimeBindingError({
                  driver,
                  detail: "Codex cannot admit a thread while a native start is unconfirmed.",
                });
              return yield* runtime.ensureThread(thread);
            }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  };
};

const makeThread = Effect.fn("DeadWriterSwitch.makeThread")(function* (
  name: string,
  cwd: string,
  initial: ModelSelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${name}:create`),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title: name,
    modelSelection: initial,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (
    ordinal: number,
    text: string,
    modelSelection: ModelSelection,
    dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"] = { type: "start_immediately" },
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${name}:send:${ordinal}`),
      threadId,
      messageId: MessageId.make(`${name}:message:${ordinal}`),
      text,
      attachments: [],
      modelSelection,
      dispatchMode,
      createdBy: "user",
      creationSource: "web",
    });
  const settled = (ordinal: number) =>
    orchestrator.streamStoredEvents.pipe(
      Stream.filter(
        ({ event }) =>
          event.threadId === threadId &&
          event.type === "run.updated" &&
          event.payload.ordinal === ordinal &&
          (event.payload.status === "completed" || event.payload.status === "failed"),
      ),
      Stream.runHead,
      Effect.andThen(orchestrator.getThreadProjection(threadId)),
      Effect.map((projection) => ({
        projection,
        run: projection.runs.find((run) => run.ordinal === ordinal)!,
        errors: projection.turnItems.flatMap((item) =>
          item.type === "error" &&
          item.runId === projection.runs.find((run) => run.ordinal === ordinal)?.id
            ? [`${item.title}: ${item.failure.message}`]
            : [],
        ),
      })),
    );
  return { orchestrator, threadId, send, settled };
});

it.live.each([
  { exit: "at once", late: false },
  { exit: "after teardown gave up on it", late: true },
])(
  "a switch after the Claude event stream died starts from the transcript: process exits $exit",
  ({ late }) =>
    Effect.gen(function* () {
      const name = `dead-claude-stream-switch-${late ? "late" : "prompt"}`;
      const cwd = yield* checkpointWorkspace(name);
      const recorded = yield* readProviderReplayTranscript(
        new URL("../../../testkit/fixtures/multi_turn/claude_transcript.ndjson", import.meta.url),
      );
      const terminalIndex = recorded.entries.findIndex(
        (entry) => entry.type === "emit_inbound" && entry.label === "result",
      );
      const terminal = recorded.entries[terminalIndex];
      assert.ok(terminal?.type === "emit_inbound");
      // The first turn is still running when the stream dies. The unsent outbound frame is where
      // the replayed process stops once closed; a gated one keeps its output open until released.
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
        ...recorded,
        entries: [
          ...recorded.entries.slice(0, terminalIndex),
          ...(late ? [{ ...terminal, label: HELD_OUTPUT }] : []),
          { type: "expect_outbound", frame: { type: "query.interrupt" } },
        ],
      });
      const gate = makeProviderReplayGate(late ? [HELD_OUTPUT] : []);
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.releaseAll()));
      const streamDied = yield* Deferred.make<void>();
      const teardownGaveUp = yield* Deferred.make<void>();
      const nextState = yield* adapterState;
      const next = selection("next-provider");
      const layerRegistry = Layer.effect(
        Adapters.ProviderAdapterRegistryV2,
        Effect.gen(function* () {
          const claude = yield* (yield* Adapters.ProviderAdapterRegistryV2).get(
            CLAUDE_MODEL_SELECTION.instanceId,
          );
          const dying: ProviderAdapter.ProviderAdapter["Service"] = {
            ...claude,
            openSession: (input) =>
              claude.openSession(input).pipe(
                Effect.map((runtime) => ({
                  ...runtime,
                  // The manager asks for later proof only once the bounded teardown failed.
                  awaitLateRetirement: Deferred.succeed(teardownGaveUp, undefined).pipe(
                    Effect.andThen(runtime.awaitLateRetirement ?? Effect.never),
                  ),
                  events: runtime.events.pipe(
                    Stream.interruptWhen(
                      Deferred.await(streamDied).pipe(
                        Effect.andThen(
                          new ProviderAdapter.ProviderAdapterEventStreamError({
                            driver: claude.driver,
                            providerSessionId: input.providerSessionId,
                            cause: "synthetic stream loss",
                          }),
                        ),
                      ),
                    ),
                  ),
                })),
              ),
          };
          const built = yield* Layer.build(
            Adapters.layerFromAdapters([dying, standIn(nextState, next.instanceId, antigravity)]),
          );
          return yield* Adapters.ProviderAdapterRegistryV2.pipe(Effect.provide(built));
        }),
      ).pipe(
        Layer.provide(
          makeClaudeRestartReplayHarness(transcript, {
            replayGate: gate,
          }).harness.makeProviderAdapterRegistryLayer(transcript),
        ),
      );
      yield* Effect.gen(function* () {
        const thread = yield* makeThread(name, cwd, CLAUDE_MODEL_SELECTION);
        yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
        yield* thread.orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );
        if (late) assert.isTrue(yield* Effect.promise(() => gate.waitForReached(HELD_OUTPUT)));
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const writer = (yield* thread.orchestrator.getThreadProjection(thread.threadId))
          .providerThreads[0]!;
        const binding = ProviderAdapter.runtimeBinding(
          writer,
          writer.runtimeIdentity!.runtimeGeneration!,
        )!;
        const source = yield* captureExclusiveSource(sessions, binding.providerSessionId);
        assert.isFalse(yield* source!.exited(binding), "a live session is no proof");
        yield* Deferred.succeed(streamDied, undefined);
        const first = yield* thread.settled(1);
        assert.equal(first.run.status, "failed");
        assert.include(first.errors.join("\n"), "event stream closed unexpectedly");

        yield* thread.send(2, "continue elsewhere", next);
        if (late) {
          yield* Deferred.await(teardownGaveUp);
          assert.lengthOf((yield* Ref.get(nextState)).opened, 0, "the old process may still run");
          assert.isFalse(yield* source!.isLive);
          assert.isFalse(yield* source!.exited(binding), "a failed finalizer is no proof");
          gate.release(HELD_OUTPUT);
        }
        const second = yield* thread.settled(2);
        assert.equal(second.run.status, "completed", second.errors.join("\n"));
        assert.isTrue(yield* source!.exited(binding));
        const started = (yield* Ref.get(nextState)).started;
        assert.lengthOf(started, 1);
        assert.equal(started[0]!.instanceId, next.instanceId);
        assert.include(started[0]!.input.message.text, MULTI_TURN_FIRST_PROMPT);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Harness.layerWithRegistry({ name, runtimePolicyOverride: { cwd } }, layerRegistry),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("a Codex account switch starts after an intermediate provider never started", () =>
  Effect.gen(function* () {
    const name = "codex-unstarted-intermediate-codex";
    const cwd = yield* checkpointWorkspace(name);
    const first = selection("codex-first");
    const middle = selection("antigravity-middle");
    const second = selection("codex-second");
    const firstState = yield* adapterState;
    const secondState = yield* adapterState;
    const refuseOpen = yield* Ref.make(true);
    yield* Effect.gen(function* () {
      const thread = yield* makeThread(name, cwd, first);
      yield* thread.send(1, "remember the first request", first);
      const original = yield* thread.settled(1);
      assert.equal(original.run.status, "completed", original.errors.join("\n"));

      yield* thread.send(2, "try the other provider", middle);
      assert.equal((yield* thread.settled(2)).run.status, "failed");

      yield* thread.send(3, "use the other account", second);
      const switched = yield* thread.settled(3);
      assert.equal(switched.run.status, "completed", switched.errors.join("\n"));
      const started = (yield* Ref.get(secondState)).started;
      assert.lengthOf(started, 1);
      assert.include(started[0]!.input.message.text, "remember the first request");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Harness.layerWithRegistry(
          { name, runtimePolicyOverride: { cwd } },
          Adapters.layerFromAdapters(
            [
              standIn(firstState, first.instanceId, codex, { pooled: true }),
              standIn(yield* adapterState, middle.instanceId, antigravity, { refuseOpen }),
              standIn(secondState, second.instanceId, codex, { pooled: true }),
            ],
            {
              continuationKeys: {
                [first.instanceId]: "shared-codex-home",
                [second.instanceId]: "shared-codex-home",
              },
            },
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "a switch to Codex starts while another conversation's start is unconfirmed in its process",
  () =>
    Effect.gen(function* () {
      const name = "codex-unconfirmed-neighbour";
      const cwd = yield* checkpointWorkspace(name);
      const source = selection("antigravity-source");
      const target = selection("codex-target");
      const targetState = yield* adapterState;
      const unconfirmed = yield* Ref.make<ProviderSessionId | null>(null);
      yield* Effect.gen(function* () {
        const neighbour = yield* makeThread(`${name}-neighbour`, cwd, target);
        yield* neighbour.send(1, "unrelated work", target);
        const unrelated = yield* neighbour.settled(1);
        assert.equal(unrelated.run.status, "completed", unrelated.errors.join("\n"));
        const sharedSession = (yield* Ref.get(targetState)).started[0]!.sessionId;
        yield* Ref.set(unconfirmed, sharedSession);

        const thread = yield* makeThread(name, cwd, source);
        yield* thread.send(1, "remember the first request", source);
        assert.equal((yield* thread.settled(1)).run.status, "completed");
        yield* thread.send(2, "continue on codex", target);
        const switched = yield* thread.settled(2);
        assert.equal(switched.run.status, "completed", switched.errors.join("\n"));
        const started = (yield* Ref.get(targetState)).started;
        assert.lengthOf(started, 2);
        assert.notEqual(started[1]!.sessionId, sharedSession);
        assert.include(started[1]!.input.message.text, "remember the first request");
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        assert.isTrue(yield* sessions.isLive(sharedSession), "the neighbour keeps its process");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Harness.layerWithRegistry(
            { name, runtimePolicyOverride: { cwd } },
            Adapters.layerFromAdapters([
              standIn(yield* adapterState, source.instanceId, antigravity),
              standIn(targetState, target.instanceId, codex, { pooled: true, unconfirmed }),
            ]),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

const heldReason = (runId: RunId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const holds = yield* makeQueueHoldStore(sql, makeJonesTablePresence(sql)).get([runId]);
    return holds.get(runId)?.reason;
  });
/** Waits until the run is held for this reason. A run that settles instead ends the wait. */
const heldFor = (
  thread: Effect.Success<ReturnType<typeof makeThread>>,
  ordinal: number,
  reason: string,
) =>
  thread.orchestrator.streamStoredEvents.pipe(
    Stream.filter(
      ({ event }) => event.type === "run.updated" && event.threadId === thread.threadId,
    ),
    Stream.mapEffect(() =>
      Effect.gen(function* () {
        const { runs } = yield* thread.orchestrator.getThreadProjection(thread.threadId);
        const run = runs.find((candidate) => candidate.ordinal === ordinal);
        if (run?.status === "failed" || run?.status === "completed")
          return yield* Effect.die("The run settled instead of waiting.");
        return run?.queueHeld === true && (yield* heldReason(run.id)) === reason ? run : undefined;
      }),
    ),
    Stream.filter((run) => run !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
/** The source provider reports that a task or its session ended. */
const sourceReports = (
  thread: Effect.Success<ReturnType<typeof makeThread>>,
  type: "provider-thread.updated" | "provider-session.updated",
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const occurredAt = yield* DateTime.now;
    const { providerThreads, providerSessions } = yield* thread.orchestrator.getThreadProjection(
      thread.threadId,
    );
    const base = { id: EventId.make(`source:${type}`), threadId: thread.threadId, occurredAt };
    yield* sink.write({
      events: [
        type === "provider-thread.updated"
          ? { ...base, type, payload: { ...providerThreads[0]!, pendingBackgroundTasks: [] } }
          : { ...base, type, payload: { ...providerSessions[0]!, status: "stopped" } },
      ],
    });
  });

it.live.each(["finished", "stopped"] as const)(
  "a switch refused while subagents work waits for them and sends once: %s",
  (outcome) =>
    Effect.gen(function* () {
      const name = `switch-waits-for-subagents-${outcome}`;
      const cwd = yield* checkpointWorkspace(name);
      const source = selection("antigravity-source");
      const target = selection("codex-target");
      const targetState = yield* adapterState;
      const working = { now: yield* Ref.make(false), asked: yield* Queue.unbounded<boolean>() };
      yield* Effect.gen(function* () {
        const thread = yield* makeThread(name, cwd, source);
        yield* thread.send(1, "remember the first request", source);
        assert.equal((yield* thread.settled(1)).run.status, "completed");

        yield* Ref.set(working.now, true);
        yield* thread.send(2, "continue on codex", target);
        const parked = yield* heldFor(thread, 2, "start_wait:exit");
        yield* Queue.clear(working.asked);
        yield* sourceReports(thread, "provider-thread.updated");
        assert.isTrue(yield* Queue.take(working.asked), "the report made it look again");
        yield* heldFor(thread, 2, "start_wait:exit");
        assert.lengthOf((yield* Ref.get(targetState)).opened, 0);

        if (outcome === "stopped") {
          yield* thread.orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${name}:stop`),
            threadId: thread.threadId,
          });
          yield* Ref.set(working.now, false);
          yield* sourceReports(thread, "provider-session.updated");
          yield* thread.send(3, "a later request", target);
          assert.equal((yield* thread.settled(3)).run.status, "completed");
          yield* heldFor(thread, 2, "stop");
          const { started } = yield* Ref.get(targetState);
          assert.lengthOf(started, 1);
          assert.include(started[0]!.input.message.text, "a later request");
          return;
        }
        yield* Ref.set(working.now, false);
        yield* sourceReports(thread, "provider-session.updated");
        const { run, errors, projection } = yield* thread.settled(2);
        assert.equal(run.status, "completed", errors.join("\n"));
        assert.equal(run.id, parked.id);
        assert.deepEqual(errors, []);
        assert.lengthOf(
          projection.messages.filter((message) => message.role === "user"),
          2,
        );
        const { started } = yield* Ref.get(targetState);
        assert.lengthOf(started, 1);
        const copies =
          started[0]!.input.message.text.split("remember the first request").length - 1;
        assert.equal(copies, 1, "the earlier conversation is sent once");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Harness.layerWithRegistryAndServices(
            { name, runtimePolicyOverride: { cwd } },
            Adapters.layerFromAdapters([
              standIn(yield* adapterState, source.instanceId, antigravity, { working }),
              standIn(targetState, target.instanceId, codex, { pooled: true }),
            ]),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each([
  { name: "a message sent while it waits", steers: false },
  { name: "a steer sent while it was starting", steers: true },
])("a start refused by a restart hold keeps its place when released: $name", ({ steers }) =>
  Effect.gen(function* () {
    const name = steers ? "restart-hold-released-steer" : "restart-hold-released";
    const cwd = yield* checkpointWorkspace(name);
    const only = selection("codex-only");
    const state = yield* adapterState;
    const held = yield* Ref.make(false);
    const starting = yield* Deferred.make<void>();
    const refuse = yield* Deferred.make<void>();
    const listeners = new Set<(threadId: ThreadId) => void>();
    yield* Effect.gen(function* () {
      const thread = yield* makeThread(name, cwd, only);
      yield* thread.send(1, "first", only);
      assert.equal((yield* thread.settled(1)).run.status, "completed");

      yield* Ref.set(held, true);
      yield* thread.send(2, "second", only);
      yield* Deferred.await(starting);
      if (steers) {
        const { runs } = yield* thread.orchestrator.getThreadProjection(thread.threadId);
        yield* thread.send(3, "third", only, { type: "steer_active", targetRunId: runs[1]!.id });
      }
      yield* Deferred.succeed(refuse, undefined);
      yield* heldFor(thread, 2, "start_wait:restart");
      if (!steers) yield* thread.send(3, "third", only);
      assert.lengthOf((yield* Ref.get(state)).started, 1);

      yield* Ref.set(held, false);
      for (const listener of listeners) listener(thread.threadId);
      const { projection } = yield* thread.settled(3);
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "completed", "completed"],
      );
      assert.deepEqual(
        (yield* Ref.get(state)).started.map(({ input }) => input.message.text),
        ["first", "second", "third"],
      );
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Harness.layerWithRegistryAndServices(
          { name, runtimePolicyOverride: { cwd } },
          Adapters.layerFromAdapters([standIn(state, only.instanceId, codex)]),
          {
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- A real restart hold needs a second server process; only these two reads matter.
            restartPreparationLayer: Layer.mock(RestartPreparation.RestartPreparation)({
              assertThreadOpen: (threadId) =>
                Effect.flatMap(Ref.get(held), (closed) =>
                  closed
                    ? Deferred.succeed(starting, undefined).pipe(
                        Effect.andThen(Deferred.await(refuse)),
                        Effect.andThen(
                          new RestartPreparation.RestartThreadHeld({ threadId, stage: "detach" }),
                        ),
                      )
                    : Effect.void,
                ),
              subscribeHoldReleased: (listener) => Effect.sync(() => void listeners.add(listener)),
            }),
          },
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("a start whose first try opened a session fails at a later restart hold", () =>
  Effect.gen(function* () {
    const name = "restart-hold-after-open";
    const cwd = yield* checkpointWorkspace(name);
    const only = selection("codex-only");
    const held = yield* Ref.make(false);
    const asked = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const thread = yield* makeThread(name, cwd, only);
      yield* thread.send(1, "first", only);
      const run = yield* thread.orchestrator.streamStoredEvents.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "run.updated" &&
          event.threadId === thread.threadId &&
          (event.payload.status === "failed" || event.payload.queueHeld === true)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(run.status, "failed", "the agent may hold this message, so it never waits");
      assert.equal(yield* Ref.get(asked), 1);
      const { turnItems } = yield* thread.orchestrator.getThreadProjection(thread.threadId);
      assert.deepEqual(
        turnItems.flatMap((item) => (item.type === "error" ? [item.title] : [])),
        ["Provider restart is held"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Harness.layerWithRegistryAndServices(
          { name, runtimePolicyOverride: { cwd } },
          Adapters.layerFromAdapters([
            standIn(yield* adapterState, only.instanceId, codex, {
              loseConversation: Ref.update(asked, (count) => count + 1).pipe(
                Effect.andThen(Ref.set(held, true)),
              ),
            }),
          ]),
          {
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- A real restart hold needs a second server process; only these two reads matter.
            restartPreparationLayer: Layer.mock(RestartPreparation.RestartPreparation)({
              assertThreadOpen: (threadId) =>
                Effect.flatMap(Ref.get(held), (closed) =>
                  closed
                    ? new RestartPreparation.RestartThreadHeld({ threadId, stage: "detach" })
                    : Effect.void,
                ),
              subscribeHoldReleased: () => Effect.void,
            }),
          },
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
