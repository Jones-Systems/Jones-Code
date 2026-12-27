import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  type ProviderSessionId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { revalidateProviderEventOrigin } from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  CLAUDE_MODEL_SELECTION,
  MULTI_TURN_FIRST_PROMPT,
} from "../../../testkit/fixtures/shared.ts";
import { CLAUDE_BACKGROUND_TASK_WAKE_PROMPT } from "../../../testkit/fixtures/claude_background_task_wake/input.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { STOP_CHILD_BUDGET_MS } from "../provider/stopBudgets.ts";
import { makeRestartAdapter, type RestartAdapterState } from "./testkit.ts";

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
        const runtime = yield* adapter.openSession(input);
        const { unconfirmed } = options;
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
    restartRunId?: RunId,
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${name}:send:${ordinal}`),
      threadId,
      messageId: MessageId.make(`${name}:message:${ordinal}`),
      text,
      attachments: [],
      modelSelection,
      dispatchMode:
        restartRunId === undefined
          ? { type: "start_immediately" }
          : { type: "restart_active", targetRunId: restartRunId },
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
        yield* Deferred.succeed(streamDied, undefined);
        const first = yield* thread.settled(1);
        assert.equal(first.run.status, "failed");
        assert.include(first.errors.join("\n"), "event stream closed unexpectedly");

        yield* thread.send(2, "continue elsewhere", next);
        if (late) {
          yield* Deferred.await(teardownGaveUp);
          assert.lengthOf((yield* Ref.get(nextState)).opened, 0, "the old process may still run");
          gate.release(HELD_OUTPUT);
        }
        const second = yield* thread.settled(2);
        assert.equal(second.run.status, "completed", second.errors.join("\n"));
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

/** The real Claude adapter over a recorded first turn, beside a second account that can take over. */
const claudeAccountSwitch = Effect.fn("DeadWriterSwitch.claudeAccountSwitch")(function* (options: {
  readonly name: string;
  readonly fixture?: "multi_turn" | "claude_background_task_wake";
  /** Ends the recording while the first turn still runs. */
  readonly interrupted?: boolean;
  readonly sharedHome?: boolean;
  readonly crash?: Deferred.Deferred<void>;
  readonly taskGate?: ReturnType<typeof makeProviderReplayGate>;
  readonly retirement?: {
    readonly confirmsWriterTreeExit?: boolean;
    readonly close: Effect.Effect<void>;
    readonly termination: Effect.Effect<void>;
  };
}) {
  const cwd = yield* checkpointWorkspace(options.name);
  const recorded = yield* readProviderReplayTranscript(
    new URL(
      `../../../testkit/fixtures/${options.fixture ?? "multi_turn"}/claude_transcript.ndjson`,
      import.meta.url,
    ),
  );
  const terminalIndex = recorded.entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "result",
  );
  const terminal = recorded.entries[terminalIndex];
  assert.ok(terminal?.type === "emit_inbound");
  const interrupt = { type: "expect_outbound" as const, frame: { type: "query.interrupt" } };
  const tasks = [];
  if (options.taskGate !== undefined) {
    const background = yield* readProviderReplayTranscript(
      new URL(
        "../../../testkit/fixtures/claude_background_task_wake/claude_transcript.ndjson",
        import.meta.url,
      ),
    );
    const result = terminal.frame as Record<string, unknown>;
    for (const entry of background.entries) {
      if (entry.type !== "emit_inbound") continue;
      const frame = entry.frame as Record<string, unknown>;
      const label = frame.subtype;
      if (label === "task_started" || label === "task_updated" || label === "task_notification")
        tasks.push({ ...entry, label, frame: { ...frame, session_id: result.session_id } });
    }
    // The reader pulls the next frame only after processing the notification.
    const nextFrame = recorded.entries.find(
      (entry) => entry.type === "emit_inbound" && entry.label === "rate_limit_event",
    );
    assert.ok(nextFrame?.type === "emit_inbound");
    tasks.push({ ...nextFrame, label: "after_task" });
  }
  // An unsent outbound frame keeps the replayed process open until something closes it.
  const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
    ...recorded,
    entries: [
      ...recorded.entries.slice(0, terminalIndex),
      ...(options.interrupted ? [interrupt, terminal, interrupt] : [terminal, ...tasks, interrupt]),
    ],
  });
  const next = selection("next-claude-account");
  const nextState = yield* adapterState;
  const opened: Array<ProviderAdapter.ProviderAdapterSessionRuntime> = [];
  const validStops: boolean[] = [];
  const layerRegistry = Layer.effect(
    Adapters.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const claude = yield* (yield* Adapters.ProviderAdapterRegistryV2).get(
        CLAUDE_MODEL_SELECTION.instanceId,
      );
      const observed: ProviderAdapter.ProviderAdapter["Service"] = {
        ...claude,
        openSession: (input) =>
          claude.openSession(input).pipe(
            Effect.tap((runtime) =>
              Effect.sync(() => {
                opened.push(runtime);
                Object.assign(runtime, {
                  events: runtime.events.pipe(
                    Stream.interruptWhen(
                      options.crash === undefined
                        ? Effect.never
                        : Deferred.await(options.crash).pipe(
                            Effect.andThen(
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: claude.driver,
                                providerSessionId: input.providerSessionId,
                                cause: "synthetic stream loss during retirement",
                              }),
                            ),
                          ),
                    ),
                    Stream.tap((event) => {
                      return event.type === "provider_session.updated" &&
                        event.providerSession.status === "stopped"
                        ? revalidateProviderEventOrigin(event, runtime).pipe(
                            Effect.result,
                            Effect.map((result) => {
                              validStops.push(result._tag === "Success");
                            }),
                          )
                        : Effect.void;
                    }),
                  ),
                });
              }),
            ),
          ),
      };
      const built = yield* Layer.build(
        Adapters.layerFromAdapters(
          [observed, standIn(nextState, next.instanceId, claude.driver)],
          options.sharedHome
            ? {
                continuationKeys: {
                  [CLAUDE_MODEL_SELECTION.instanceId]: "same-home",
                  [next.instanceId]: "same-home",
                },
              }
            : undefined,
        ),
      );
      return yield* Adapters.ProviderAdapterRegistryV2.pipe(Effect.provide(built));
    }),
  ).pipe(
    Layer.provide(
      makeClaudeRestartReplayHarness(transcript, {
        ...(options.retirement === undefined
          ? {}
          : { retirementForQuery: () => options.retirement! }),
        ...(options.taskGate ? { replayGate: options.taskGate } : {}),
      }).harness.makeProviderAdapterRegistryLayer(transcript),
    ),
  );
  return {
    cwd,
    next,
    nextState,
    opened,
    validStops,
    layer: Harness.layerWithRegistry(
      { name: options.name, runtimePolicyOverride: { cwd } },
      layerRegistry,
    ),
  };
});

it.effect(
  "an account switch ends the open idle Claude process before the next account starts",
  () =>
    Effect.gen(function* () {
      const name = "open-claude-switch";
      const closing = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(exited, undefined));
      const setup = yield* claudeAccountSwitch({
        name,
        retirement: {
          close: Deferred.succeed(closing, undefined).pipe(Effect.asVoid),
          termination: Deferred.await(exited),
        },
      });
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
        yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
        const first = yield* thread.settled(1);
        assert.equal(first.run.status, "completed", first.errors.join("\n"));
        const source = first.projection.providerSessions[0]!.id;
        assert.isTrue(yield* sessions.isLive(source));

        yield* thread.send(2, "continue on the other account", setup.next);
        yield* Deferred.await(closing);
        // Past the adapter's own close budget: running out of time is not proof of an exit.
        yield* TestClock.adjust(STOP_CHILD_BUDGET_MS + 500);
        assert.lengthOf((yield* Ref.get(setup.nextState)).opened, 0);
        yield* Deferred.succeed(exited, undefined);

        const second = yield* thread.settled(2);
        assert.equal(second.run.status, "completed", second.errors.join("\n"));
        assert.lengthOf((yield* Ref.get(setup.nextState)).started, 1);
        assert.isFalse(yield* sessions.isLive(source));
      }).pipe(Effect.scoped, Effect.provide(setup.layer));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "an account switch during a Claude turn stops that turn and starts on the next account",
  () =>
    Effect.gen(function* () {
      const name = "running-claude-switch";
      const setup = yield* claudeAccountSwitch({ name, interrupted: true });
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
        yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
        yield* thread.orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );
        const running = yield* thread.orchestrator.getThreadProjection(thread.threadId);
        yield* thread.send(2, "continue on the other account", setup.next, running.runs[0]!.id);
        yield* thread.orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.providerInstanceId === setup.next.instanceId &&
              (event.payload.status === "completed" || event.payload.status === "failed"),
          ),
          Stream.runHead,
        );
        const after = yield* thread.orchestrator.getThreadProjection(thread.threadId);
        assert.equal(
          after.runs.at(-1)!.status,
          "completed",
          after.turnItems
            .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
            .join("\n"),
        );
        assert.lengthOf((yield* Ref.get(setup.nextState)).started, 1);
        assert.isFalse(yield* sessions.isLive(running.providerSessions[0]!.id));
      }).pipe(Effect.scoped, Effect.provide(setup.layer));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each([
  "background work",
  "another conversation",
  "another process generation",
  "no writer scope",
] as const)("Claude refuses to retire a session with %s and leaves it running", (reason) =>
  Effect.gen(function* () {
    const name = `claude-retire-refused-${reason.replaceAll(" ", "-")}`;
    const background = reason === "background work";
    let closes = 0;
    const setup = yield* claudeAccountSwitch({
      name,
      fixture: background ? "claude_background_task_wake" : "multi_turn",
      retirement: {
        confirmsWriterTreeExit: reason !== "no writer scope",
        close: Effect.sync(() => void closes++),
        termination: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
      yield* thread.send(
        1,
        background ? CLAUDE_BACKGROUND_TASK_WAKE_PROMPT : MULTI_TURN_FIRST_PROMPT,
        CLAUDE_MODEL_SELECTION,
      );
      const { projection, run, errors } = yield* thread.settled(1);
      assert.equal(run.status, "completed", errors.join("\n"));
      const writer = projection.providerThreads.find((row) => row.id === run.providerThreadId)!;
      const refused = yield* setup.opened[0]!.retireThreadForTransfer!({
        providerThread:
          reason === "another process generation"
            ? {
                ...writer,
                runtimeIdentity: { ...writer.runtimeIdentity!, runtimeGeneration: "replaced" },
              }
            : writer,
        allowProducerRetirement: reason !== "another conversation",
      }).pipe(Effect.flip);
      assert.include(
        refused.message + String("detail" in refused ? refused.detail : ""),
        background
          ? "still has work running"
          : reason === "another conversation"
            ? "Another conversation"
            : reason === "no writer scope"
              ? "Cannot verify the complete Claude writer tree"
              : "unconfirmed captured Claude conversation",
      );
      assert.equal(closes, 0);
    }).pipe(Effect.scoped, Effect.provide(setup.layer));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("a switch that resumes the same Claude transcript emits a valid stopped event", () =>
  Effect.gen(function* () {
    const name = "same-home-stop";
    const setup = yield* claudeAccountSwitch({ name, sharedHome: true });
    yield* Effect.gen(function* () {
      const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
      yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
      assert.equal((yield* thread.settled(1)).run.status, "completed");
      yield* thread.send(2, "continue", setup.next);
      const second = yield* thread.settled(2);
      assert.equal(second.run.status, "completed", second.errors.join("\n"));
      assert.deepEqual(setup.validStops, [true]);
    }).pipe(Effect.scoped, Effect.provide(setup.layer));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("a busy refusal before Claude closes permits a fresh send when the task ends", () =>
  Effect.gen(function* () {
    const name = "same-home-retry";
    const gate = makeProviderReplayGate(["task_started", "task_updated", "after_task"]);
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.releaseAll()));
    let closes = 0;
    const setup = yield* claudeAccountSwitch({
      name,
      sharedHome: true,
      taskGate: gate,
      retirement: { close: Effect.sync(() => void closes++), termination: Effect.void },
    });
    yield* Effect.gen(function* () {
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
      yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
      const first = yield* thread.settled(1);
      assert.equal(first.run.status, "completed", first.errors.join("\n"));
      const old = first.projection.providerThreads.find(
        (row) => row.id === first.run.providerThreadId,
      )!;
      const binding = ProviderAdapter.runtimeBinding(old, old.runtimeIdentity!.runtimeGeneration!)!;
      const runtime = setup.opened[0]!;
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("task_started")));
      gate.release("task_started");
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("task_updated")));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      const refusal = yield* Effect.flip(
        sessions.detach({
          providerSessionId: old.providerSessionId!,
          threadId: thread.threadId,
          requireWriterRetirement: true,
        }),
      );
      assert.equal(refusal._tag, "WriterRetirementError");
      assert.equal(closes, 0);
      assert.isTrue(yield* sessions.isLive(old.providerSessionId!));
      const observer = yield* sessions.captureThreadRetirement!(binding);
      gate.release("task_updated");
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("after_task")));
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      gate.release("after_task");
      yield* thread.send(2, "retry", setup.next);
      const second = yield* thread.settled(2);
      assert.equal(second.run.status, "completed", second.errors.join("\n"));
      assert.isNull(observer);
      assert.equal(closes, 1);
      assert.lengthOf((yield* Ref.get(setup.nextState)).started, 1);
    }).pipe(Effect.scoped, Effect.provide(setup.layer));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "a late busy refusal settles its observer after stream loss without clearing the close fence",
  () =>
    Effect.gen(function* () {
      const name = "busy-stream-loss";
      const crash = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const refuse = yield* Deferred.make<void>();
      const closing = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<void>();
      const setup = yield* claudeAccountSwitch({
        name,
        sharedHome: true,
        crash,
        retirement: {
          close: Deferred.succeed(closing, undefined).pipe(Effect.asVoid),
          termination: Deferred.await(exit),
        },
      });
      yield* Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
        yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
        const first = yield* thread.settled(1);
        const old = first.projection.providerThreads.find(
          (row) => row.id === first.run.providerThreadId,
        )!;
        const binding = ProviderAdapter.runtimeBinding(
          old,
          old.runtimeIdentity!.runtimeGeneration!,
        )!;
        const runtime = setup.opened[0]!;
        Object.assign(runtime, {
          retireThreadForTransfer: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(refuse)),
              Effect.andThen(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: runtime.driver,
                  reason: "retirement_refused_before_close",
                  detail: "busy",
                }),
              ),
            ),
        });
        const detach = yield* sessions
          .detach({
            threadId: thread.threadId,
            providerSessionId: old.providerSessionId!,
            requireWriterRetirement: true,
          })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(entered);
        const observer = yield* sessions.captureThreadRetirement!(binding);
        assert.isNotNull(observer);
        yield* Deferred.succeed(crash, undefined);
        yield* Deferred.await(closing);
        assert.isFalse(yield* sessions.isLive(old.providerSessionId!));
        yield* Deferred.succeed(refuse, undefined);
        assert.equal((yield* Fiber.join(detach))._tag, "WriterRetirementError");
        const proof = yield* observer!.awaitRetired.pipe(
          Effect.result,
          Effect.forkChild({ startImmediately: true }),
        );
        const fence = yield* sessions.awaitThreadRetirement!({
          threadId: thread.threadId,
          instanceId: setup.next.instanceId,
        }).pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.equal(proof.pollUnsafe()?._tag, "Success");
        assert.equal((yield* Fiber.join(proof))._tag, "Failure");
        assert.isNull(yield* sessions.captureThreadRetirement!(binding));
        assert.isUndefined(fence.pollUnsafe());
        yield* Deferred.succeed(exit, undefined);
        assert.equal((yield* Fiber.join(fence))._tag, "Success");
      }).pipe(
        Effect.ensuring(Deferred.succeed(exit, undefined)),
        Effect.scoped,
        Effect.provide(setup.layer),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("an unscoped refusal keeps the same transcript fenced after session close", () =>
  Effect.gen(function* () {
    const name = "no-writer-proof";
    const setup = yield* claudeAccountSwitch({
      name,
      sharedHome: true,
      retirement: { confirmsWriterTreeExit: false, close: Effect.void, termination: Effect.void },
    });
    yield* Effect.gen(function* () {
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const thread = yield* makeThread(name, setup.cwd, CLAUDE_MODEL_SELECTION);
      yield* thread.send(1, MULTI_TURN_FIRST_PROMPT, CLAUDE_MODEL_SELECTION);
      assert.equal((yield* thread.settled(1)).run.status, "completed");
      yield* thread.send(2, "switch account", setup.next);
      const second = yield* thread.settled(2);
      assert.equal(second.run.status, "failed");
      yield* sessions.close(second.projection.providerSessions[0]!.id);
      yield* thread.send(3, "retry after closing", setup.next);
      const retry = yield* thread.settled(3).pipe(Effect.timeoutOption("8 seconds"));
      assert.equal(retry._tag, "None");
      assert.notInclude(second.errors.join("\n"), "close the previous session");
      assert.lengthOf((yield* Ref.get(setup.nextState)).started, 0);
    }).pipe(Effect.scoped, Effect.provide(setup.layer));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
