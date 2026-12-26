// Jones coverage from the Jones version of orchestration-v2/Adapters/AntigravityAdapter.test.ts. Upstream moved that
// suite to AdapterHarness in 597f909ce78f; the cases here assert Jones behavior on the legacy
// session-runtime harness.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type AntigravityAdapterOptions,
  type AntigravityAdapterRuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapter,
} from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";

const _flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
});

function _permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

const layerSession = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("AntigravityAdapter workspace changes", () => {
  it.effect(
    "starts a fresh native session and reports an unapplied source resume when the workspace changes",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-old-" });
        const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-new-" });
        const runtimeInputs: Array<{ readonly cwd: string; readonly resumeSessionId?: string }> =
          [];
        const instanceId = ProviderInstanceId.make("antigravity-workspace-handoff-test");
        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => {
            runtimeInputs.push({
              cwd: input.cwd,
              ...(input.resumeSessionId === undefined
                ? {}
                : { resumeSessionId: input.resumeSessionId }),
            });
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const threadId = ThreadId.make("thread-antigravity-workspace-handoff");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const now = yield* DateTime.now;
        const oldSessionId = "old-antigravity-session-id";
        const providerSessionId = ProviderSessionId.make("provider-session-antigravity-handoff");
        const capabilities = yield* adapter.getCapabilities();
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId,
          modelSelection,
          initialNativeThreadId: oldSessionId,
          resumeFromSession: {
            id: ProviderSessionId.make("provider-session-antigravity-previous"),
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: instanceId,
            status: "stopped",
            cwd: workspaceA,
            model: modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspaceB,
          }),
        });
        assert.deepEqual(runtimeInputs, [{ cwd: workspaceB }]);

        const previousProviderThread: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("provider-thread-antigravity-old"),
          appThreadId: threadId,
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId: instanceId,
          providerSessionId,
          ownerNodeId: null,
          status: "idle",
          nativeThreadRef: {
            driver: ProviderDriverKind.make("antigravity"),
            nativeId: oldSessionId,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: null,
          createdAt: now,
          updatedAt: now,
        };
        const resumeResult = yield* Effect.result(
          session.resumeThread({
            providerThread: previousProviderThread,
            threadId,
            modelSelection,
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: workspaceB,
            }),
          }),
        );
        assert.equal(resumeResult._tag, "Failure");
        if (resumeResult._tag === "Failure") {
          assert.isTrue(
            ProviderAdapter.isUnappliedSourceResume(resumeResult.failure, previousProviderThread),
          );
        }
      }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly steerDispatchGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    readonly runtimeLifecycle?: ProviderAdapter.ProviderRuntimeLifecycle;
    readonly delayedTermination?: Deferred.Deferred<Effect.Effect<void>>;
    /** Finalization pauses here between marking the turn finalized and clearing it. */
    readonly finalizeGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Trailing transcript reads pause here while holding transcriptDrainPermit. */
    readonly trailingTranscriptGate?: {
      readonly armed: Ref.Ref<boolean>;
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      readonly reconcileChecked: Deferred.Deferred<void>;
    };
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let native: RuntimeService;
  let terminate: AntigravityAdapterRuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterOptions = {
    instanceId,
    selfInvocation,
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    makeRuntime: (input) => {
      terminate = input.onTermination;
      const delayed = options?.delayedTermination;
      const notify = input.onTermination;
      return makeAntigravityAcpRuntime({
        ...input,
        ...(delayed === undefined || notify === undefined
          ? {}
          : {
              onTermination: (error) =>
                Deferred.succeed(delayed, notify(error)).pipe(Effect.andThen(Effect.never)),
            }),
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.tap((runtime) =>
          Effect.sync(() => {
            native = runtime;
          }),
        ),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          cancel: Effect.sync(() => {
            cancels += 1;
          }),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
              if (prompts.length > 1 && options?.steerDispatchGate !== undefined) {
                yield* Deferred.succeed(options.steerDispatchGate.reached, undefined);
                yield* Deferred.await(options.steerDispatchGate.release);
              }
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                if (options?.onSteerPrompt !== undefined) {
                  const handled = yield* options.onSteerPrompt({
                    attempt: prompts.length - 1,
                    prompt: payload.prompt,
                    send,
                  });
                  if (handled !== undefined) return handled;
                }
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              if (options?.initialToolCalls !== undefined) {
                for (const toolUpdate of options.initialToolCalls) {
                  yield* send(toolUpdate);
                }
              } else {
                yield* send(
                  detachedChildProfile === undefined
                    ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                    : {
                        sessionUpdate: "tool_call",
                        toolCallId: "call_research",
                        kind: "other",
                        title: "Run invoke_subagent",
                        status: "completed",
                        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                      },
                );
              }
              if (options?.skipInitialReply !== true) {
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "I'll render once the fetch finishes." },
                });
              }
              if (options?.skipInitialUsage !== true) yield* send(usage);
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const finalizeGate = options?.finalizeGate;
  const trailingTranscriptGate = options?.trailingTranscriptGate;
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: crypto,
          fileSystem: yield* FileSystem.FileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapter(adapterOptions)
      : yield* makeAcpAdapter({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
            ...(finalizeGate === undefined
              ? {}
              : {
                  executedModel: () =>
                    Deferred.succeed(finalizeGate.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizeGate.release)),
                      Effect.as(undefined),
                    ),
                }),
            ...(trailingTranscriptGate === undefined
              ? {}
              : {
                  ...(baseFlavor.readSubagentTranscript === undefined
                    ? {}
                    : {
                        readSubagentTranscript: (readInput) =>
                          Effect.gen(function* () {
                            if (
                              readInput.finalize &&
                              (yield* Ref.get(trailingTranscriptGate.armed))
                            ) {
                              yield* Ref.set(trailingTranscriptGate.armed, false);
                              yield* Deferred.succeed(trailingTranscriptGate.reached, undefined);
                              yield* Deferred.await(trailingTranscriptGate.release);
                            }
                            return yield* baseFlavor.readSubagentTranscript!(readInput);
                          }),
                      }),
                  ...(baseFlavor.subagentsOutlivingPrompt === undefined
                    ? {}
                    : {
                        subagentsOutlivingPrompt: (queryInput) =>
                          baseFlavor.subagentsOutlivingPrompt!(queryInput).pipe(
                            Effect.tap((working) =>
                              Effect.gen(function* () {
                                if (
                                  working.atWork.length > 0 &&
                                  (yield* Deferred.isDone(trailingTranscriptGate.reached))
                                ) {
                                  yield* Deferred.succeed(
                                    trailingTranscriptGate.reconcileChecked,
                                    undefined,
                                  );
                                }
                              }),
                            ),
                          ),
                      }),
                }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
            onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: options?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    ...(options?.runtimeLifecycle === undefined
      ? {}
      : { runtimeLifecycle: options.runtimeLifecycle }),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const appThread: ProviderAdapter.ProviderAdapterTurnInput["appThread"] = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project-antigravity-wake"),
    title: "Antigravity wake",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: process.cwd(),
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread,
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    send,
    events,
    startTurn,
    adapter,
    appThread,
    runtimePolicy,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    prompts,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    exitAgent: () => native.notify("_test/exit", { code: 19 }),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("AntigravityAdapter work after the prompt ends", () => {
  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.

  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.

  const releaseRunningCommand = Effect.fnUntraced(function* (
    run: Effect.Success<ReturnType<typeof openSessionWithRunningCommand>>,
  ) {
    yield* run.startTurn(1, false);
    const original = (yield* run.throughPromptSettled).findLast(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === run.command.toolCallId,
    );
    if (original?.type !== "turn_item.updated") return assert.fail("missing running command");
    assert.equal(original.turnItem.status, "running");
    const taskIds = ["mock-session-1/task-2"];
    const released = yield* run.session.awaitBackgroundTasks!({
      providerThread: run.providerThread,
      taskIds,
      awaited: false,
    });
    assert.deepEqual(released.matched, taskIds);
    yield* TestClock.adjust("5 seconds");
    return original;
  });

  it.effect.each([true, false])(
    "keeps released command failure through replacement while rejecting stale output (lifecycle: %s)",
    (withLifecycle) =>
      Effect.gen(function* () {
        const delayedTermination = yield* Deferred.make<Effect.Effect<void>>();
        let generation = 0;
        const runtimeLifecycle: ProviderAdapter.ProviderRuntimeLifecycle = {
          reserve: () => Effect.sync(() => `producer-${++generation}`),
          admit: () => Effect.void,
          bind: ({ providerThread, runtimeGeneration, requested, observed }) =>
            Effect.succeed({
              ...providerThread,
              runtimeIdentity: { runtimeGeneration, requested, observed },
            }),
          abandon: () => Effect.void,
          invalidate: () => Effect.void,
        };
        const run = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          undefined,
          { delayedTermination, ...(withLifecycle ? { runtimeLifecycle } : {}) },
        );
        const original = yield* releaseRunningCommand(run);
        const first = (yield* run.throughTerminal).at(-1);
        assert.equal(first?.type === "turn.terminal" && first.status, "completed");
        yield* run.exitAgent();
        const late = yield* Deferred.await(delayedTermination);
        yield* run.startTurn(2, false);
        yield* late;
        yield* run.releaseSteer;
        const events = yield* run.throughTerminal;
        const next = events.at(-1);
        if (next?.type !== "turn.terminal") return assert.fail("missing replacement terminal");
        assert.equal(next.status, "completed");
        const updates = events.filter(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.id === original.turnItem.id,
        );
        assert.lengthOf(updates, 1);
        const [failed] = updates;
        if (failed?.type !== "turn_item.updated") return assert.fail("missing command failure");
        assert.equal(failed.turnItem.status, "failed");
        // Replay the untouched objects after retirement. The manager must discard the old
        // native update and deliver the session's cleanup before the new terminal.
        const pending = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const registry = ProviderAdapterRegistry.layerSingle({
          ...run.adapter,
          openSession: () => Effect.succeed({ ...run.session, events: Stream.fromQueue(pending) }),
        });
        const delivered = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          yield* sink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId: run.threadId }),
                type: "thread.created",
                threadId: run.threadId,
                occurredAt: run.appThread.createdAt,
                payload: run.appThread,
              },
            ],
          });
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const managed = yield* manager.open({
            threadId: run.threadId,
            providerSessionId: run.session.providerSessionId,
            modelSelection: run.appThread.modelSelection,
            runtimePolicy: run.runtimePolicy,
            revalidateStartAdmission: Effect.void,
          });
          const subscription = yield* managed.subscribeEvents!();
          yield* Queue.offerAll(pending, [original, failed, next]);
          return yield* subscription.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.ensuring(subscription.close),
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "antigravity-released-command" },
              registry,
              { runEffectWorker: false, recoverOnStartup: false },
            ),
          ),
        );
        assert.deepEqual(Array.from(delivered), [failed, next]);
        assert.lengthOf(run.offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a released command once when the agent exits during finalization", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const run = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        undefined,
        {
          finalizeGate: { reached, release },
        },
      );
      const original = yield* releaseRunningCommand(run);
      yield* Deferred.await(reached);
      yield* run.runtimeDies;
      yield* Deferred.succeed(release, undefined);
      const events = yield* run.throughTerminal;
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.id === original.turnItem.id
            ? [event.turnItem.status]
            : [],
        ),
        ["failed"],
      );
      assert.lengthOf(run.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  // `waiting=false` lets the run end while the command keeps running, as with a daemon.

  // agy 1.5.11 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn
  // and goes on under the new one. session/cancel would end its running commands and subagents.

  // regression: #45844 coordinator wakes an existing idle swarm worker and waits on the board
  // without launching a new subagent, leaving no open tools or subagents while the worker works.

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
});

// regression: #39917 a runtime that replaced a dead agent loaded the session, lost the model list,
// and every later send failed on the rejected model.
