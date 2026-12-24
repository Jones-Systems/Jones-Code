import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type ProviderSessionId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Harness from "../../../../testkit/ProviderReplayHarness.ts";
import { CLAUDE_MODEL_SELECTION } from "../../../../testkit/fixtures/shared.ts";
import * as ServerConfig from "../../../config.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import { SERVER_FAILURE_INTERRUPT_NOTE } from "../../../orchestration-v2/RestartBackgroundNote.ts";

const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const FIRST_PROMPT = "Respond with exactly: idle resume first turn complete";
const SECOND_PROMPT = "Respond with exactly: idle resume second turn complete";

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets real SQLite and file work finish between clock steps, not a wait for time
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** Start retries, idle release and admission waits all run on the test clock. */
const advanceUntil = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    effect,
    Effect.forever(TestClock.adjust("1 second").pipe(Effect.andThen(eventLoopTurn))),
  );

/** One recorded Claude thread on the real manager, whose first CLI exits when the test says so. */
const withRecordedThread = <E>(
  name: string,
  test: (fixture: {
    readonly send: (label: string, text: string) => Effect.Effect<Fiber.Fiber<string>>;
    readonly settle: (run: Fiber.Fiber<string>) => Effect.Effect<string>;
    readonly providerSessionId: Effect.Effect<ProviderSessionId>;
    readonly sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
    readonly nativeExit: Deferred.Deferred<void>;
    readonly closeStarted: Deferred.Deferred<void>;
    readonly opens: () => number;
    readonly assertComplete: Effect.Effect<void>;
  }) => Effect.Effect<void, E>,
  options: Pick<Harness.ProviderReplayLayerOptions, "wrapEventSink"> & {
    /** What the CLI receives when the first run failed: the user's text after the server's note. */
    readonly secondPrompt?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* checkpointWorkspace(name);
    const stateRoot = yield* fs.makeTempDirectoryScoped({ prefix: `${name}-state-` });
    const config = yield* Harness.makeReplayServerConfig(name).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        makeTempDirectory: (request) => fs.makeTempDirectory({ ...request, directory: stateRoot }),
      }),
    );
    const recorded = yield* readProviderReplayTranscript(
      new URL(
        "../../../../testkit/fixtures/claude_idle_resume/claude_transcript.ndjson",
        import.meta.url,
      ),
    );
    const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
      ...recorded,
      entries: recorded.entries.map((entry) =>
        entry.type === "expect_outbound" && entry.label === "prompt.offer:2"
          ? {
              ...entry,
              frame: {
                type: "prompt.offer",
                message: {
                  type: "user",
                  message: { role: "user", content: options.secondPrompt ?? SECOND_PROMPT },
                  parent_tool_use_id: null,
                },
              },
            }
          : entry,
      ),
    });
    const nativeExit = yield* Deferred.make<void>();
    const closeStarted = yield* Deferred.make<void>();
    let opens = 0;
    const replay = makeClaudeRestartReplayHarness(transcript, {
      retirementForQuery: () =>
        ++opens === 1
          ? {
              close: Deferred.succeed(closeStarted, undefined).pipe(Effect.asVoid),
              termination: Deferred.await(nativeExit),
            }
          : {},
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make(`thread:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${name}:create`),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: name,
        modelSelection: CLAUDE_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const scope = yield* Effect.scope;
      yield* test({
        send: Effect.fnUntraced(function* (label, text) {
          const messageId = MessageId.make(`${name}:${label}`);
          const settled = yield* sink.stream({ threadId, afterSequence: 0 }).pipe(
            Stream.map(({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === messageId &&
              (event.payload.status === "completed" || event.payload.status === "failed")
                ? event.payload.status
                : undefined,
            ),
            Stream.filter((status) => status !== undefined),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.orDie,
            Effect.forkIn(scope),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${name}:${label}`),
            threadId,
            messageId,
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          return settled;
        }, Effect.orDie),
        settle: (run) => advanceUntil(Fiber.join(run)),
        providerSessionId: orchestrator.getThreadProjection(threadId).pipe(
          Effect.map((projection) => {
            const id = projection.providerThreads[0]?.providerSessionId;
            assert.ok(id);
            return id;
          }),
          Effect.orDie,
        ),
        sessions,
        nativeExit,
        closeStarted,
        opens: () => opens,
        assertComplete: replay.assertComplete.pipe(Effect.orDie),
      });
    }).pipe(
      Effect.ensuring(Deferred.succeed(nativeExit, undefined)),
      Effect.scoped,
      Effect.provide(
        Harness.layerWithRegistryAndServices(
          { name, runtimePolicyOverride: { cwd } },
          replay.harness.makeProviderAdapterRegistryLayer(transcript),
          {
            ...(options.wrapEventSink === undefined
              ? {}
              : { wrapEventSink: options.wrapEventSink }),
            serverConfigLayer: Layer.succeed(ServerConfig.ServerConfig, config),
          },
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(layerIdAllocatorWithRandom, NodeServices.layer)),
  );

const releaseAtDeadline = Effect.fnUntraced(function* (
  sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"],
  providerSessionId: ProviderSessionId,
) {
  const releasing = yield* sessions
    .release({ providerSessionId, reason: "idle_timeout" })
    .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
  yield* TestClock.adjust("10 seconds");
  const released = yield* Fiber.join(releasing);
  assert.isTrue(Exit.isFailure(released), "the caller keeps its bounded failure");
  if (Exit.isFailure(released)) assert.isDefined(findProviderControlOutcomeUnknown(released.cause));
});

it.effect("a thread reopens once its captured CLI is proved gone after the close deadline", () =>
  withRecordedThread("claude-late-proof", (thread) =>
    Effect.gen(function* () {
      assert.equal(yield* thread.settle(yield* thread.send("first", FIRST_PROMPT)), "completed");
      yield* releaseAtDeadline(thread.sessions, yield* thread.providerSessionId);
      yield* Deferred.succeed(thread.nativeExit, undefined);
      yield* eventLoopTurn;
      assert.equal(yield* thread.settle(yield* thread.send("second", SECOND_PROMPT)), "completed");
      assert.equal(thread.opens(), 2);
      yield* thread.assertComplete;
    }),
  ),
);

it.effect("a message sent before the late proof waits for it instead of failing", () =>
  withRecordedThread("claude-wake-before-proof", (thread) =>
    Effect.gen(function* () {
      assert.equal(yield* thread.settle(yield* thread.send("first", FIRST_PROMPT)), "completed");
      yield* releaseAtDeadline(thread.sessions, yield* thread.providerSessionId);
      const waiting = yield* thread.send("second", SECOND_PROMPT);
      yield* advanceUntil(Effect.sleep("60 seconds"));
      assert.equal(thread.opens(), 1, "the wake must not open a second process while it waits");
      assert.isUndefined(waiting.pollUnsafe());
      yield* Deferred.succeed(thread.nativeExit, undefined);
      assert.equal(yield* thread.settle(waiting), "completed");
      assert.equal(thread.opens(), 2);
      yield* thread.assertComplete;
    }),
  ),
);

it.effect("a thread stays refused while its captured CLI is never proved gone", () =>
  withRecordedThread("claude-missing-proof", (thread) =>
    Effect.gen(function* () {
      assert.equal(yield* thread.settle(yield* thread.send("first", FIRST_PROMPT)), "completed");
      yield* releaseAtDeadline(thread.sessions, yield* thread.providerSessionId);
      assert.equal(yield* thread.settle(yield* thread.send("fenced", SECOND_PROMPT)), "failed");
      // Elapsed time is never proof.
      yield* TestClock.adjust("6 hours");
      assert.equal(yield* thread.settle(yield* thread.send("later", SECOND_PROMPT)), "failed");
      assert.equal(thread.opens(), 1, "an unproved writer must never gain a second process");
    }),
  ),
);

it.effect("a run stalled before its terminal does not fence the thread its idle release ends", () =>
  Effect.gen(function* () {
    const stalled = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* withRecordedThread(
      "claude-stalled-ingestion",
      (thread) =>
        Effect.gen(function* () {
          const first = yield* thread.send("first", FIRST_PROMPT);
          yield* advanceUntil(Deferred.await(stalled));
          // The CLI has finished its turn and exits as soon as it is asked to.
          yield* Deferred.succeed(thread.nativeExit, undefined);
          // Its idle timer runs out while the run is still writing.
          yield* advanceUntil(Deferred.await(thread.closeStarted));
          yield* TestClock.adjust("10 seconds");
          yield* Deferred.succeed(resume, undefined);
          assert.equal(yield* thread.settle(first), "failed");
          assert.equal(
            yield* thread.settle(yield* thread.send("second", SECOND_PROMPT)),
            "completed",
          );
          assert.equal(thread.opens(), 2);
          yield* thread.assertComplete;
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined))),
      {
        secondPrompt: `${SERVER_FAILURE_INTERRUPT_NOTE}\n\nUser message:\n${SECOND_PROMPT}`,
        // The run falls behind its provider just before the turn's terminal.
        wrapEventSink: (sink) => ({
          ...sink,
          consumeProviderEvents: (source, ...consumer) =>
            sink.consumeProviderEvents(
              source.pipe(
                Stream.tap((event) =>
                  event.type === "message.updated"
                    ? Deferred.succeed(stalled, undefined).pipe(
                        Effect.andThen(Deferred.await(resume)),
                      )
                    : Effect.void,
                ),
              ),
              ...consumer,
            ),
        }),
      },
    );
  }),
);
