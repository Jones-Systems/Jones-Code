// Jones coverage from the Jones version of orchestration-v2/testkit/ProviderSwitch.integration.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import { CodexInlineHistoryStart } from "../provider/codex/HistoryDeliveryOutcome.ts";
import { withOwnerSelectionIngress } from "../threadConfiguration/ownerIngress.ts";
import { NativeSessionIdentityRejected } from "../taskContinuation/requiredNativeSession.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeProviderCapabilities,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { canReuseCodexContextUsage } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";
import { CommandPolicyCapabilityUnsupportedError } from "../../orchestration-v2/CommandPolicy.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const threadId = ThreadId.make("thread:provider-switch");
const projectId = ProjectId.make("project:provider-switch");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER = ProviderDriverKind.make("acp");
// Upstream dropped its Grok fixture; these scenarios only need an ACP instance named grok.
const GROK_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("grok"),
  model: "grok-build",
} satisfies ModelSelection;

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  /** Like an ACP agent restarted under a loaded thread whose native session is gone. */
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  /** Jones: runs after each queued refusal is consumed, before the start fails. */
  readonly onRefusal?: Effect.Effect<void>;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  /** Like a replacement runtime whose initialize timed out. */
  readonly failForcedNativeThreadOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly holdOpenSession?: Deferred.Deferred<void>;
  /** A tool call the held turn reports running before it holds. */
  readonly heldRunningToolCall?: {
    readonly id: TurnItemId;
    readonly toolName: string;
  };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  /** Like ACP: opening resumes the initial native id, and forcing a new thread restarts the runtime. */
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  // ACP cannot truncate, so its rollback answers with a fresh, empty native session.
  // Claude answers a rewind to the start of a thread with a new provider thread on an empty session.
  readonly rollback?: "truncates" | "replaces_native_thread" | "replaces_provider_thread";
  readonly beforeForcedNativeThread?: Effect.Effect<void>;
  readonly beforeWriterRetirement?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.holdOpenSession !== undefined) yield* Deferred.await(input.holdOpenSession);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        if (input.closedSessions !== undefined) {
          const closedSessions = input.closedSessions;
          yield* Effect.addFinalizer(() =>
            Ref.update(closedSessions, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        }
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_thread, options) =>
                  input.subagentOnlyBackgroundWork && options?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                // Like Claude: native subagents are visible only to the session-wide
                // probe, never to the per-thread roster probe.
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined) {
                yield* Ref.update(input.runtimeStarts, (starts) => [...starts, "replacement"]);
              }
              if (threadInput.forceNewNativeThread && input.beforeForcedNativeThread !== undefined)
                yield* input.beforeForcedNativeThread;
              if (
                threadInput.forceNewNativeThread &&
                input.failForcedNativeThreadOnce !== undefined &&
                (yield* Ref.getAndSet(input.failForcedNativeThreadOnce, false))
              )
                return yield* unimplemented(input.driver, "initialize timed out");
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              return {
                id:
                  threadInput.existingProviderThread?.id ??
                  ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: threadInput.existingProviderThread?.ownerNodeId ?? null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: input.driver,
                  providerSessionId: sessionInput.providerSessionId,
                  providerThreadId: providerThread.id,
                  ...(providerThread.nativeThreadRef?.nativeId == null
                    ? {}
                    : { unappliedSourceNativeId: providerThread.nativeThreadRef.nativeId }),
                  cause: "Synthetic source unavailable before native resume.",
                });
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (left) => Math.max(0, left - 1))) > 0
              ) {
                if (input.onRefusal !== undefined) yield* input.onRefusal;
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ?? new ClaudeBackgroundWorkBlocksQueryReplacementError(),
                });
              }
              yield* Effect.yieldNow;
              const inlineHistory =
                input.driver === "codex" ? yield* CodexInlineHistoryStart : undefined;
              if (inlineHistory !== undefined) {
                assert.isTrue(inlineHistory.tryDispatch());
                inlineHistory.markAcknowledged();
              }
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turnInput.providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: null,
                      ordinal: turnInput.runOrdinal,
                      status: "running",
                      startedAt,
                      completedAt: null,
                    },
                  });
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver: input.driver,
                    turnItem: {
                      id: input.heldRunningToolCall.id,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnInput.runOrdinal * 100 + 1,
                      status: "running",
                      title: null,
                      startedAt,
                      completedAt: null,
                      updatedAt: startedAt,
                      type: "dynamic_tool",
                      toolName: input.heldRunningToolCall.toolName,
                      input: {},
                    },
                  });
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (
                input.rejectedNativeThreads &&
                input.failedRunOrdinals?.has(turnInput.runOrdinal)
              ) {
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              }
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) || rejectedHistory
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: terminalStatus,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                      ? { promptDropped: true as const }
                      : {}),
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                    ? { promptDropped: true as const }
                    : {}),
                },
              ];
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    status: "error",
                    updatedAt: eventTime,
                  },
                });
              }
              for (const event of providerEvents) {
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({ providerThread: rolledBack }) => {
            // A real adapter hands back a fresh provider thread here, which has observed no runtime;
            // the predecessor's identity must not ride along into the replacement.
            const { runtimeIdentity: predecessorIdentity, ...withoutIdentity } = rolledBack;
            void predecessorIdentity;
            const providerThread =
              input.rollback === "replaces_provider_thread" ? withoutIdentity : rolledBack;
            return input.rollback === undefined
              ? unimplemented(input.driver, "rollbackThread unused in provider switch test")
              : Effect.succeed({
                  providerThread:
                    input.rollback === "truncates" || providerThread.nativeThreadRef === null
                      ? providerThread
                      : {
                          ...providerThread,
                          ...(input.rollback === "replaces_provider_thread"
                            ? {
                                id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                                firstRunOrdinal: null,
                                lastRunOrdinal: null,
                              }
                            : {}),
                          nativeThreadRef: {
                            ...providerThread.nativeThreadRef,
                            nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                          },
                          nativeConversationHeadRef: null,
                        },
                  providerTurns: [],
                  messages: [],
                  runtimeRequests: [],
                });
          },
          // This adapter never forks natively. Jones falls back to portable context only when the
          // adapter proves the source was left unforked, which a stub that does nothing can say.
          forkThread: ({ sourceProviderThread }) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: input.driver,
                providerThreadId: sourceProviderThread.id,
                ...(sourceProviderThread.nativeThreadRef?.nativeId == null
                  ? {}
                  : { unappliedSourceNativeId: sourceProviderThread.nativeThreadRef.nativeId }),
                cause: "forkThread unused in provider switch test",
              }),
            ),
        };
        const managed = yield* ProviderReplayHarness.withReplayThreadPublication(
          sessionInput,
          runtime,
        );
        const beforeRetirement = input.beforeWriterRetirement;
        const retire = managed.retireThreadForTransfer;
        if (beforeRetirement === undefined || retire === undefined) return managed;
        const retireThreadForTransfer: typeof retire = (request) =>
          beforeRetirement(request.providerThread).pipe(Effect.andThen(retire(request)));
        return { ...managed, retireThreadForTransfer };
      }),
  };
}

// None of these provider-switch tests exercise git checkpoints or file diffs.
// Supplying an isolated non-git scratch directory per scenario preserves every
// checkpoint scope and outbox effect while avoiding thousands of git spawns on
// an unchanged dummy README.
const reusedWorkspaces = new Map<string, string>();

const reuseWorkspace = (name: string, root: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      reusedWorkspaces.set(name, root);
    }),
    () => Effect.sync(() => void reusedWorkspaces.delete(name)),
  );

beforeAll(() =>
  Effect.gen(function* () {
    const original = ReplayWorkspace.checkpointWorkspace;
    const makeScratchWorkspace = Effect.fn("ProviderSwitch.scratchWorkspace")(function* (
      name: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.makeTempDirectoryScoped({ prefix: `t3-orchestrator-v2-${name}-` });
    }, Effect.provide(NodeServices.layer));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    const spy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) => {
        if (files !== undefined) return original(name, files);
        const existing = reusedWorkspaces.get(name);
        return existing === undefined ? makeScratchWorkspace(name) : Effect.succeed(existing);
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        spy.mockRestore();
        reusedWorkspaces.clear();
      }),
    );
  }),
);

describe.concurrent("orchestration v2 provider switching", () => {
  it.live.each([
    "compact-native",
    "compact-legacy",
    "large-current-input",
    "screenshot-fallback",
    "screenshot-reported-capacity-native",
    "screenshot-option-change-retry-native",
    "screenshot-exhausted-target-native",
    "screenshot-exhausted-target-fallback",
    "screenshot-exhausted-target-estimate-native",
    "screenshot-exhausted-target-oversized-native",
    "screenshot-exhausted-target-tight-native",
    "screenshot-exhausted-target-background-native",
    "screenshot-exhausted-target-subagent-native",
    "prior-images-reasoning-change-replacement-small-native",
    "imported-prior-images-fallback",
    "prior-images-telemetry-native",
    "prior-images-unsent-native",
    "prior-images-legacy-replacement-native",
    "delivery-write-failure",
  ] as const)("preserves handoffs through %s", (scenario) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reasoningScenario = scenario.includes("reasoning-change");
      const turnUsageScenario = reasoningScenario || scenario.includes("turn-usage");
      const modelScenario =
        scenario.includes("model") || scenario.includes("option-change") || reasoningScenario;
      const failStartOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const generation = yield* Ref.make(0);
      const pendingBackgroundWork = yield* Ref.make(false);
      const priorImages = scenario.includes("prior-images");
      const exhaustedTarget = scenario.includes("exhausted-target");
      const replaceNative = scenario.includes("replacement");
      const capacityScenario = modelScenario || scenario.includes("reported-capacity");
      const returning =
        scenario === "large-current-input" ||
        scenario.includes("-change-") ||
        priorImages ||
        exhaustedTarget;
      const targetSelection: ModelSelection = !modelScenario
        ? CLAUDE_MODEL_SELECTION
        : {
            ...CLAUDE_MODEL_SELECTION,
            ...(reasoningScenario
              ? { options: [{ id: "reasoningEffort", value: "low" }] }
              : scenario.includes("option-change")
                ? { options: [{ id: "contextWindow", value: "1m" }] }
                : { model: `${CLAUDE_MODEL_SELECTION.model}-large` }),
          };
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Original partial work" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: scenario.includes("target-estimate")
            ? { 2: "x".repeat(64_000) }
            : {},
          capturedTurns,
          ...(scenario.includes("retry") || scenario.includes("unsent") ? { failStartOnce } : {}),
          ...(replaceNative ? { failResumeOnce, nativeThreadGeneration: generation } : {}),
          ...(exhaustedTarget ? { nativeThreadGeneration: generation } : {}),
          ...(scenario.includes("target-background") || scenario.includes("target-subagent")
            ? {
                pendingBackgroundWork,
                subagentOnlyBackgroundWork: scenario.includes("target-subagent"),
              }
            : {}),
          ...(scenario.includes("reported-capacity")
            ? { initialContextUsage: { usedTokens: 999_999, maxTokens: 1_000_000 } }
            : {}),
          ...(turnUsageScenario
            ? {
                canReuseContextUsage: canReuseCodexContextUsage,
                tokenUsageByRunOrdinal: {
                  2: {
                    usedTokens: replaceNative ? 30_000 : 37_321,
                    maxTokens: replaceNative
                      ? scenario.includes("small")
                        ? 32_000
                        : 64_000
                      : 258_400,
                  },
                },
              }
            : modelScenario
              ? {
                  getModelContextWindow: (selection: ModelSelection) =>
                    selection.model.endsWith("-large") ||
                    selection.options?.some(
                      (option) => option.id === "contextWindow" && option.value === "1m",
                    )
                      ? 1_000_000
                      : 32_000,
                }
              : scenario === "large-current-input" || priorImages || exhaustedTarget
                ? {
                    getModelContextWindow: () =>
                      scenario.includes("target-tight") ? 18_241 : 32_000,
                  }
                : {}),
          ...(scenario.endsWith("-native") || scenario === "large-current-input"
            ? { injectedHistory }
            : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const screenshot: ChatAttachment = {
          type: "image",
          id: "screenshot",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const screenshots = Array.from(
          {
            length:
              scenario.includes("eight") || capacityScenario
                ? 8
                : scenario.includes("pair")
                  ? 2
                  : 1,
          },
          (_, index) => ({ ...screenshot, id: `screenshot-${index}` }),
        );
        const targetOrdinal = returning ? 4 : 2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`regression:${ordinal}`),
            threadId,
            messageId: MessageId.make(`regression:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments:
              turnUsageScenario && ordinal === 2
                ? Array.from({ length: 8 }, (_, index) => ({
                    ...screenshot,
                    id: `prior-${index}`,
                  }))
                : turnUsageScenario && ordinal >= targetOrdinal
                  ? [screenshot, { ...screenshot, id: "current-2" }]
                  : scenario.startsWith("screenshot") &&
                      ordinal >= targetOrdinal &&
                      (!exhaustedTarget || ordinal === targetOrdinal)
                    ? screenshots
                    : priorImages && ordinal === (scenario.startsWith("imported") ? 1 : 2)
                      ? [screenshot]
                      : [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        const wait = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("regression:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Handoff regression",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
        yield* wait(1);
        const write = eventSink.write;
        const spy =
          scenario === "delivery-write-failure"
            ? vi.spyOn(eventSink, "write").mockImplementation((input) =>
                input.events.some(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.delivery?.status === "inline",
                )
                  ? Effect.fail(
                      new EventSink.EventSinkWriteError({
                        eventCount: input.events.length,
                        cause: "bookkeeping unavailable",
                      }),
                    )
                  : write(input),
              )
            : undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
        const current = scenario.startsWith("compact")
          ? "/compact"
          : scenario.includes("target-oversized")
            ? "x".repeat(40_000)
            : capacityScenario && !turnUsageScenario
              ? "x".repeat(70_000)
              : scenario === "large-current-input"
                ? "x".repeat(9_000)
                : "Continue work";
        if (returning) {
          if (scenario.includes("unsent")) yield* Ref.set(failStartOnce, true);
          yield* dispatch(
            2,
            turnUsageScenario
              ? "x".repeat(27_460)
              : scenario.includes("target-estimate")
                ? "x".repeat(12_000)
                : "Establish target",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2);
          if (exhaustedTarget) {
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          }
          if (exhaustedTarget && !scenario.includes("target-estimate")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("exhausted-target-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          if (modelScenario && !turnUsageScenario) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("old-model-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...target,
                    contextUsage: {
                      usedTokens: 30_000,
                      maxTokens: 32_000,
                      autoCompactThreshold: 31_000,
                    },
                  },
                },
              ],
            });
          }
          if (scenario.includes("legacy-replacement")) {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* eventSink.write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          if (scenario.includes("telemetry")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("compacted-context-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 100, maxTokens: 32_000 } },
                },
              ],
            });
          }
          yield* dispatch(
            3,
            priorImages && !replaceNative
              ? "New source constraint " + "q".repeat(9_000)
              : "New source constraint",
            CODEX_MODEL_SELECTION,
          );
          yield* wait(3);
        }
        if (replaceNative) {
          // Switching back to Codex already released Claude's session.
          yield* Ref.set(failResumeOnce, true);
        }
        if (scenario.includes("retry")) yield* Ref.set(failStartOnce, true);
        if (scenario.includes("target-background") || scenario.includes("target-subagent"))
          yield* Ref.set(pendingBackgroundWork, true);
        yield* dispatch(targetOrdinal, current, targetSelection);
        yield* wait(targetOrdinal);
        if (scenario.includes("retry")) {
          const failed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(failed.runs.at(-1)?.status, "failed");
          const failedUsage = failed.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!.contextUsage;
          if (reasoningScenario || scenario.includes("turn-usage")) {
            assert.deepEqual(failedUsage, { usedTokens: 37_321, maxTokens: 258_400 });
          } else {
            assert.deepEqual(failedUsage, { usedTokens: 30_000, maxTokens: 1_000_000 });
          }
          if (reasoningScenario) {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach-before-reasoning-retry"),
              threadId,
              providerSessionId: target.providerSessionId!,
            });
            yield* worker.drain();
          }
          yield* dispatch(targetOrdinal + 1, current, targetSelection);
          yield* wait(targetOrdinal + 1);
        }
        if (reasoningScenario && replaceNative) {
          const replaced = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            replaced.runs.at(-1)?.status,
            scenario.includes("small") ? "failed" : "completed",
          );
          const target = replaced.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          assert.isNull(target.contextUsage);
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.driver,
            scenario.includes("small") ? CODEX_DRIVER : CLAUDE_DRIVER,
          );
          return;
        }
        if (replaceNative) {
          if (scenario.includes("legacy-replacement")) {
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            const handoff = recovered.contextHandoffs.at(-1)!;
            const { history: _history, ...legacyHandoff } = handoff;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("legacy-replacement-handoff"),
                  type: "context-handoff.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...legacyHandoff,
                    delivery: {
                      nativeThreadId: handoff.delivery!.nativeThreadId,
                      status: handoff.delivery!.status,
                      itemIds: [],
                    },
                  },
                },
              ],
            });
          }
          yield* dispatch(
            targetOrdinal + 1,
            "Continue after native replacement",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 1);
          yield* dispatch(
            targetOrdinal + 2,
            "Another source constraint " + "q".repeat(9_000),
            CODEX_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 2);
          yield* dispatch(targetOrdinal + 3, current, CLAUDE_MODEL_SELECTION);
          yield* wait(targetOrdinal + 3);
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        if (
          scenario.includes("target-oversized") ||
          scenario.includes("target-tight") ||
          scenario.includes("target-background") ||
          scenario.includes("target-subagent")
        ) {
          assert.equal(projection.runs.at(-1)?.status, "failed");
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(projection.messages.at(-1)!.text, current);
          assert.deepEqual(projection.messages.at(-1)!.attachments, screenshots);
          if (scenario.includes("target-background") || scenario.includes("target-subagent")) {
            assert.isTrue(yield* Ref.get(pendingBackgroundWork));
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.",
            );
          }
          return;
        }
        assert.equal(
          projection.runs.at(-1)?.status,
          scenario === "compact-legacy" ? "failed" : "completed",
          JSON.stringify(projection.turnItems.filter((item) => item.type === "error")),
        );
        if (exhaustedTarget) {
          assert.equal(yield* Ref.get(generation), 2);
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.driver === CLAUDE_DRIVER,
          );
          assert.notEqual(turns[0]!.nativeThreadId, turns[1]!.nativeThreadId);
          const latestRun = projection.runs.at(-1)!;
          assert.equal(
            projection.attempts.find((attempt) => attempt.id === latestRun.activeAttemptId)!
              .nativeThreadId,
            turns[1]!.nativeThreadId,
          );
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : turns[1]!.text;
          assert.include(context, "Original request with constraints");
          assert.include(context, "Original partial work");
          assert.include(context, "New source constraint");
          assert.include(turns[1]!.text, current);
          assert.deepEqual(turns[1]!.attachments, screenshots);
          const historyBeforeFollowup = yield* Ref.get(injectedHistory);
          yield* dispatch(5, "Continue after automatic recovery", CLAUDE_MODEL_SELECTION);
          yield* wait(5);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Continue after automatic recovery",
          );
          assert.deepEqual(yield* Ref.get(injectedHistory), historyBeforeFollowup);
          if (scenario.includes("target-estimate")) {
            yield* dispatch(6, "Another source turn", CODEX_MODEL_SELECTION);
            yield* wait(6);
            yield* dispatch(7, "Return after recovery", CLAUDE_MODEL_SELECTION);
            yield* wait(7);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
            assert.equal(yield* Ref.get(generation), 2);
          }
          return;
        }
        if (priorImages) {
          const handoff = projection.contextHandoffs.at(-1)!;
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : (yield* Ref.get(capturedTurns)).at(-1)!.text;
          const shouldFit =
            turnUsageScenario ||
            scenario.startsWith("imported") ||
            scenario.includes("telemetry") ||
            scenario.includes("unsent") ||
            replaceNative;
          const sourceText =
            `${replaceNative ? "Another" : "New"} source constraint ` + "q".repeat(9_000);
          const sourceItem = projection.turnItems.find(
            (item) => item.type === "user_message" && item.text === sourceText,
          )!;
          assert.isDefined(sourceItem);
          if (shouldFit) {
            assert.include(context, sourceText);
            assert.include(
              projection.contextHandoffs
                .filter(
                  (record) =>
                    record.targetRunId ===
                    (scenario.includes("retry")
                      ? projection.runs.find((run) => run.ordinal === targetOrdinal)!.id
                      : projection.runs.at(-1)!.id),
                )
                .flatMap((record) => record.delivery?.itemIds ?? []),
              sourceItem.id,
            );
          } else {
            assert.notInclude(context, "q".repeat(9_000));
            assert.isAbove(handoff.delivery!.omittedItemIds!.length, 0);
          }
          const latestRun = projection.runs.at(-1)!;
          const latestAttempt = projection.attempts.find(
            (attempt) => attempt.id === latestRun.activeAttemptId,
          )!;
          const target = projection.providerThreads.find(
            (thread) => thread.id === latestAttempt.providerThreadId,
          )!;
          assert.equal(latestAttempt.nativeThreadId, target.nativeThreadRef!.nativeId);
          if (turnUsageScenario) {
            if (replaceNative) assert.isNull(target.contextUsage);
            else assert.deepEqual(target.contextUsage, { usedTokens: 37_321, maxTokens: 258_400 });
            assert.lengthOf((yield* Ref.get(capturedTurns)).at(-1)!.attachments, 2);
          }
          if (replaceNative) assert.equal(yield* Ref.get(generation), 2);
          return;
        }
        const handoff = projection.contextHandoffs.at(-1)!;
        if (scenario.startsWith("screenshot")) {
          assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, screenshots);
        }
        if (scenario === "compact-legacy") {
          assert.isTrue(
            projection.turnItems.some(
              (item) => item.type === "compaction" && item.title === "Nothing to compact yet",
            ),
          );
          assert.isFalse(
            (yield* Ref.get(capturedTurns)).some((turn) => turn.driver === CLAUDE_DRIVER),
          );
          const { history: _history, ...legacyHandoff } = handoff;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("legacy-handoff-shape"),
                type: "context-handoff.updated",
                threadId,
                runId: handoff.targetRunId,
                occurredAt: yield* DateTime.now,
                payload: legacyHandoff,
              },
            ],
          });
          assert.isUndefined(handoff.delivery);
          yield* dispatch(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
          yield* wait(3);
          // The delivery record settles after the provider accepts the start, which can outlast the run.
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "context-handoff.updated" &&
                event.payload.id !== handoff.id &&
                event.payload.delivery !== undefined &&
                event.payload.delivery.status !== "pending",
            ),
            Stream.runHead,
          );
          const afterCompact = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterCompact.runs.at(-1)?.status, "completed");
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
          assert.equal(afterCompact.contextHandoffs.at(-1)?.delivery?.status, "inline");
        } else if (
          scenario === "delivery-write-failure" ||
          (scenario.startsWith("screenshot") && scenario.endsWith("fallback"))
        ) {
          assert.equal(
            handoff.delivery?.status,
            scenario.startsWith("screenshot") ? "inline" : "pending",
          );
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
        } else {
          assert.equal(handoff.delivery?.status, "injected");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
          assert.include(
            yield* encodeJson(yield* Ref.get(injectedHistory)),
            "Original request with constraints",
          );
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${scenario}`,
              runtimePolicyOverride: {
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live.each([
    "live",
    "legacy",
    "raw-error",
    "other-error",
    "repaired-native",
    "background",
  ] as const)("preserves the native Codex conversation after rejected history: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const rejectedNativeThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
        const pendingBackgroundWork = yield* Ref.make(false);
        const code =
          scenario === "raw-error"
            ? "other"
            : scenario === "other-error"
              ? "serverOverloaded"
              : "invalid_encrypted_content";
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            rejectedNativeThreads,
            pendingBackgroundWork,
            subagentOnlyBackgroundWork: true,
            failedRunOrdinals: new Set([2]),
            failure: makeProviderFailure({
              code,
              message:
                scenario === "raw-error"
                  ? JSON.stringify({
                      error: {
                        code: "invalid_encrypted_content",
                        message: "Encrypted content could not be verified",
                      },
                    })
                  : "Encrypted content could not be verified",
              class: "provider_error",
            }),
            responseByRunOrdinal: { 1: "BASELINE_OK", 3: "RECOVERY_OK", 4: "FOLLOWUP_OK" },
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = Effect.fn("rejectedHistory.dispatch")(function* (
            ordinal: number,
            text: string,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rejected:${ordinal}`),
              threadId,
              messageId: MessageId.make(`rejected:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("rejected:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Rejected Codex history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal(
            (yield* dispatch(1, "Reply BASELINE_OK; remember the constraint")).runs.at(-1)?.status,
            "completed",
          );
          const failed = yield* dispatch(2, "Continue using encrypted history");
          assert.equal(failed.runs.at(-1)?.status, "failed");
          assert.isTrue(
            failed.turnItems.some((item) => item.type === "error" && item.failure.code === code),
          );
          if (scenario === "legacy") {
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("rejected:detach"),
              threadId,
              providerSessionId: failed.providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
          }
          if (scenario === "legacy") {
            yield* (yield* EventSink.EventSinkV2).write({
              events: failed.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...attempt }, index) => ({
                  id: EventId.make(`rejected:legacy:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: attempt,
                }),
              ),
            });
          }
          if (scenario === "repaired-native") {
            const providerThread = failed.providerThreads[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("rejected:repaired-native"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: {
                    ...providerThread,
                    nativeThreadRef: {
                      ...providerThread.nativeThreadRef!,
                      nativeId: "already-repaired",
                    },
                  },
                },
              ],
            });
          }
          if (scenario === "background") yield* Ref.set(pendingBackgroundWork, true);
          const recovered = yield* dispatch(3, "huh");
          if (scenario === "repaired-native") {
            assert.equal(recovered.runs.at(-1)?.status, "completed");
            assert.equal(
              (yield* Ref.get(capturedTurns)).at(-1)?.nativeThreadId,
              "already-repaired",
            );
            assert.isTrue(
              recovered.turnItems.some(
                (item) => item.type === "assistant_message" && item.text === "RECOVERY_OK",
              ),
            );
            const next = yield* dispatch(4, "Continue in the repaired conversation");
            assert.equal(next.runs.at(-1)?.status, "completed");
            assert.equal(
              (yield* Ref.get(capturedTurns)).at(-1)?.nativeThreadId,
              "already-repaired",
            );
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(next.contextHandoffs, 0);
            assert.lengthOf(yield* Ref.get(injectedHistory), 0);
            return;
          }
          assert.equal(recovered.runs.at(-1)?.status, "failed");
          if (scenario === "background") yield* Ref.set(pendingBackgroundWork, false);
          const final =
            scenario === "background"
              ? yield* dispatch(4, "Continue after the worker finished")
              : recovered;
          assert.equal(final.runs.at(-1)?.status, "failed");
          assert.equal(yield* Ref.get(generation), 1);
          assert.lengthOf(yield* Ref.get(injectedHistory), 0);
          assert.lengthOf(final.contextHandoffs, 0);
          const original = failed.providerThreads[0]!;
          assert.deepEqual(
            final.providerThreads.find((thread) => thread.id === original.id)?.nativeThreadRef,
            original.nativeThreadRef,
          );
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, scenario === "other-error" ? 3 : 2);
          assert.isTrue(
            turns.every((turn) => turn.nativeThreadId === original.nativeThreadRef?.nativeId),
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "codex-rejected-history",
                runtimePolicyOverride: {
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  const unverifiedReplacementHarness = <A, E, R>(
    name: string,
    adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
    body: (helpers: {
      readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
      readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
      readonly dispatchRequest: (
        ordinal: number,
        selection: ModelSelection,
      ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
      readonly awaitSettled: (
        ordinal: number,
      ) => Effect.Effect<
        number,
        Orchestrator.OrchestratorV2Error | EffectWorker.OrchestrationEffectWorkerError
      >;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("unverified-replacement:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Unverified replacement",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        return yield* body({
          orchestrator,
          worker,
          dispatchRequest: (ordinal, selection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`unverified-replacement:${ordinal}`),
              threadId,
              messageId: MessageId.make(`unverified-replacement:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            }),
          awaitSettled: (ordinal) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" ||
                    event.payload.status === "failed" ||
                    event.payload.status === "interrupted"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            ),
        });
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name,
              runtimePolicyOverride: {
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            ProviderAdapterRegistry.layerFromAdapters(adapters),
          ),
        ),
      ),
    );
  // Replacement bookkeeping is a full-thread summary handoff plus a resume-fallback transfer.
  const replacementRecordsFor = (projection: OrchestrationV2ThreadProjection, runId: string) => [
    ...projection.contextHandoffs.filter(
      (handoff) => handoff.targetRunId === runId && handoff.strategy === "full_thread_summary",
    ),
    ...projection.contextTransfers.filter(
      (transfer) =>
        transfer.targetRunId === runId && transfer.id.includes("provider_resume_fallback"),
    ),
  ];

  // regression: #46045 the agent's stdout broke during session/load at turn start.
  it.live(
    "recovers in a fresh native session when session/load at turn start fails in transport",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const loseNativeSessionOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "lost-native-session-transport",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilities,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              loseNativeSessionOnce,
              lostNativeSessionCause: new EffectAcpErrors.AcpTransportError({
                operation: "read-input-stream",
                method: "session/load",
                detail: "Antigravity sent a protocol line that is too large.",
                cause: new Error("protocol line too large"),
              }),
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ],
          ({ orchestrator, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* Ref.set(loseNativeSessionOnce, true);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);

              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run2 = projection.runs.at(-1)!;
              const failure = projection.turnItems.findLast((item) => item.type === "error");
              assert.equal(
                run2.status,
                "completed",
                `turn 2 failed: ${failure?.type === "error" ? failure.failure.message : "no error item"}`,
              );
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(turns.length, 2);
              assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
            }),
        );
      }),
  );

  // A generic open failure provides no proof that the attempted replacement was unapplied.
  it.live("holds an unverified replacement after its session fails to open", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const failForcedNativeThreadOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        "replacement-open-fails",
        [
          makeTestAdapter({
            instanceId: GROK_MODEL_SELECTION.instanceId,
            driver: GROK_DRIVER,
            capabilities: AcpProviderCapabilities,
            modelSelection: GROK_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            failForcedNativeThreadOnce,
            // Like ACP: a thread marked broken is never resumed.
            brokenRunOrdinals: new Set(),
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, GROK_MODEL_SELECTION);
            yield* awaitSettled(1);
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("replacement-open-fails:detach"),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* Ref.set(failForcedNativeThreadOnce, true);
            yield* dispatchRequest(2, GROK_MODEL_SELECTION);
            yield* awaitSettled(2);
            yield* dispatchRequest(3, GROK_MODEL_SELECTION);
            yield* awaitSettled(3);
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 1);
            for (const run of projection.runs.slice(1)) {
              assert.equal(run.status, "failed");
              assert.deepEqual(replacementRecordsFor(projection, run.id), []);
            }
          }),
      );
    }),
  );

  it.live("keeps failing honestly on the next turn after rejecting a reused session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-next-turn",
        [
          // Resume always fails and every ensureThread returns the same native id.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResume: true,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);
            // The rejected session must not count as loaded, or this turn would skip resume and
            // run on it without the recovery history.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              ["completed", "failed", "failed"],
            );
            assert.deepEqual(replacementRecordsFor(projection, projection.runs[2]!.id), []);
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  it.live("retains the original binding when a stopped replacement has no publication proof", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const replacementRequested = yield* Deferred.make<void>();
      const releaseReplacement = yield* Deferred.make<void>();
      yield* unverifiedReplacementHarness(
        "unverified-replacement-interrupted",
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            beforeForcedNativeThread: Deferred.succeed(replacementRequested, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReplacement)),
            ),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* Deferred.await(replacementRequested);
            const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            assert.equal(run2.status, "starting");
            // run.interrupt would also cancel the start effect, so move the run on directly to
            // reach the window where the replacement session exists but is not yet recorded.
            const settledAt = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("unverified-replacement-interrupted"),
                  type: "run.updated",
                  threadId,
                  runId: run2.id,
                  occurredAt: settledAt,
                  payload: { ...run2, status: "interrupted", completedAt: settledAt },
                },
              ],
            });
            yield* Deferred.succeed(releaseReplacement, undefined);

            // The returned replacement has no exact publication proof. A later
            // attempt must not use it or silently reopen the original writer.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);
            const final = yield* orchestrator.getThreadProjection(threadId);
            const run3 = final.runs.at(-1)!;
            assert.equal(final.runs[1]?.status, "interrupted");
            assert.deepEqual(replacementRecordsFor(final, run2.id), []);
            assert.equal(run3.status, "failed");
            assert.isNull(run3.startedAt);
            const refusal = final.turnItems.find(
              (item) => item.runId === run3.id && item.type === "error",
            );
            assert.equal(
              refusal?.type === "error" ? refusal.failure.code : null,
              "provider_runtime_binding_binding_establishment_failed",
            );
            assert.deepEqual(replacementRecordsFor(final, run3.id), []);
            assert.equal(
              final.providerThreads[0]?.nativeThreadRef?.nativeId,
              original.nativeThreadRef?.nativeId,
            );
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 1);
            assert.equal(turns[0]?.nativeThreadId, original.nativeThreadRef?.nativeId);
          }),
      );
    }),
  );

  it.live.each(["an older handoff", "a missed request"] as const)(
    "keeps the latest turn when a resume fallback also delivers %s",
    (older) =>
      Effect.gen(function* () {
        // A run that fails before its provider turn starts is retried as a missed request.
        const missed = older === "a missed request";
        const name = `resume-fallback-handoff-order${missed ? "-missed" : ""}`;
        const failStartOnce = yield* Ref.make(false);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const oldResult = `old result ${"o".repeat(2_500)}`;
        const latestResult = `latest result ${"l".repeat(2_500)}`;
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: oldResult, 3: latestResult },
            capturedTurns,
            injectedHistory,
            failResume: true,
            ...(missed ? { failStartOnce } : { failedRunOrdinals: new Set([2]) }),
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runAfterDetach = Effect.fn("runAfterDetach")(function* (
            ordinal: number,
            text: string,
          ) {
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId != null) {
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`handoff-order:detach:${ordinal}`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`handoff-order:${ordinal}`),
              threadId,
              messageId: MessageId.make(`handoff-order:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("handoff-order:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback handoff order",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runAfterDetach(1, `Original brief ${"b".repeat(9_000)}`);
          yield* Ref.set(failStartOnce, missed);
          yield* runAfterDetach(2, missed ? `Request 2 ${"r".repeat(6_000)}` : "Request 2");
          yield* runAfterDetach(3, "Request 3");
          const historyBeforeRun4 = (yield* Ref.get(injectedHistory)).length;
          yield* runAfterDetach(4, "Request 4");

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            ["completed", "failed", "completed", "completed"],
          );
          const run4NativeThreadId = (yield* Ref.get(capturedTurns)).at(-1)?.nativeThreadId;
          // Run 3's summary already covers run 2's handoff, so run 4's fresh session must not get it again.
          assert.notEqual(
            projection.contextHandoffs.find(
              (handoff) => handoff.targetRunId === projection.runs[1]?.id,
            )?.delivery?.nativeThreadId,
            run4NativeThreadId,
          );
          const run4History = yield* encodeJson(
            (yield* Ref.get(injectedHistory)).slice(historyBeforeRun4),
          );
          assert.include(run4History, "Original brief");
          assert.include(run4History, latestResult);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  // Jones: a Claude start the adapter proved unsent, for a cause that clears within seconds, is
  // retried once within the same attempt. Each start consumes one queued refusal.
  it.live.each([
    ["clears after one refusal", true, 1, "completed", 0],
    ["keeps refusing", true, 3, "failed", 1],
    ["was not proven unsent", false, 3, "failed", 2],
  ] as const)(
    "retries a busy continued Claude session once when it %s",
    ([, prePrompt, refusals, status, refusalsLeft]) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const refuseStarts = yield* Ref.make(0);
        const busy = new NativeSessionIdentityRejected({
          expected: "native-session",
          observed: null,
          reason: "unobserved_live_query",
        });
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            refuseStarts,
            refusalCause: prePrompt
              ? new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: CLAUDE_DRIVER,
                  threadId,
                  providerThreadId: ProviderThreadId.make("provider-thread:busy-session"),
                  runId: RunId.make("run:busy-session"),
                  cause: busy,
                  refusedBeforePrompt: true,
                })
              : busy,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("busy-session:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Busy session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* Ref.set(refuseStarts, refusals);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("busy-session:1"),
            threadId,
            messageId: MessageId.make("busy-session:1"),
            createdBy: "user",
            creationSource: "web",
            text: "Continue the task",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs.length, 1);
          assert.equal(projection.runs[0]?.status, status);
          assert.equal(projection.attempts.length, 1);
          assert.equal(yield* Ref.get(refuseStarts), refusalsLeft);
          assert.equal((yield* Ref.get(capturedTurns)).length, status === "completed" ? 1 : 0);
          if (status === "failed") {
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            const message = failure?.type === "error" ? failure.failure.message : "";
            assert.include(message, "still busy");
            assert.notInclude(message, "The provider could not start this turn");
            if (prePrompt) assert.include(message, "Nothing was sent to Claude.");
          }
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `busy-session-retry-${refusals}-${prePrompt}`,
                runtimePolicyOverride: {
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
  );

  // Jones: Stop during the retry delay must prevent the second start. Earlier background work does
  // not keep the refused run running here (an active run has no pending background work), but the
  // retry also reads the run's stop request for Stop paths that leave the run running.
  it.live("does not retry a refused Claude start after Stop reaches the run", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const refuseStarts = yield* Ref.make(0);
      const pendingBackgroundWork = yield* Ref.make(false);
      const refused = yield* Deferred.make<void>();
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          refuseStarts,
          pendingBackgroundWork,
          onRefusal: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
          refusalCause: new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: CLAUDE_DRIVER,
            threadId,
            providerThreadId: ProviderThreadId.make("provider-thread:busy-session-stop"),
            runId: RunId.make("run:busy-session-stop"),
            cause: new NativeSessionIdentityRejected({
              expected: "native-session",
              observed: null,
              reason: "unobserved_live_query",
            }),
            refusedBeforePrompt: true,
          }),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const settled = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                event.payload.status !== "preparing" &&
                event.payload.status !== "starting" &&
                event.payload.status !== "running",
            ),
            Stream.runHead,
          );
        const send = (ordinal: number) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`busy-session-stop:${ordinal}`),
            threadId,
            messageId: MessageId.make(`busy-session-stop:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: `Request ${ordinal}`,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("busy-session-stop:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Busy session stop",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* send(1);
        yield* settled(1);
        yield* worker.drain();
        yield* Ref.set(pendingBackgroundWork, true);
        yield* Ref.set(refuseStarts, 1);
        yield* send(2);
        yield* Deferred.await(refused);
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("busy-session-stop:stop"),
          threadId,
          runId: run.id,
        });
        yield* settled(2);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs.at(-1)?.status, "interrupted");
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === run.id,
          ),
        );
        assert.equal(yield* Ref.get(refuseStarts), 0);
        assert.deepEqual(
          (yield* Ref.get(capturedTurns)).map((turn) => turn.text),
          ["Request 1"],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "busy-session-stop",
              runtimePolicyOverride: {
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            registry,
          ),
        ),
      );
    }),
  );

  it.live.each(
    (
      [
        ["failed", false, false, false, false],
        ["failed", false, false, false, true],
        ["failed", true, true, true],
        ["interrupted", false, true, false],
        ["interrupted", true, false, true],
        ["cancelled", false, false, false],
        ["cancelled", true, true, false],
      ] as const
    ).map(
      ([status, queued, returning, native, broken]) =>
        [
          `${status}${broken ? " broken" : ""} context ${queued ? "through the queue" : "immediately"} to ${returning ? "a returning" : "a new"} provider via ${native ? "native history" : "text"}`,
          { status, queued, returning, native, broken },
        ] as const,
    ),
  )("hands off %s", ([, { status, queued, returning, native, broken }]) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sourceOrdinal = returning ? 2 : 1;
      const sourceSelection = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
      const targetSelection = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
      const generation = yield* Ref.make(0);
      const originalPrompt = "Keep the release marker violet and preserve the existing API.";
      const partialResponse = "I checked the API and found the release configuration.";
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
        (
          [
            [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilities],
            [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilities],
          ] as const
        ).map(([modelSelection, driver, capabilities]) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver,
            capabilities,
            modelSelection,
            responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
            capturedTurns,
            ...(native && modelSelection.instanceId === targetSelection.instanceId
              ? { injectedHistory }
              : {}),
            ...(modelSelection.instanceId === sourceSelection.instanceId
              ? {
                  failedRunOrdinals: new Set(status === "failed" ? [sourceOrdinal] : []),
                  ...(broken
                    ? {
                        brokenRunOrdinals: new Set([sourceOrdinal]),
                        nativeThreadGeneration: generation,
                      }
                    : {}),
                  interruptedRunOrdinals: new Set(status === "interrupted" ? [sourceOrdinal] : []),
                  cancelledRunOrdinals: new Set(status === "cancelled" ? [sourceOrdinal] : []),
                  holdRunOrdinal: sourceOrdinal,
                  holdFirstTurn: started,
                  releaseFirstTurn: release,
                }
              : {}),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const waitForRun = (
          ordinal: number,
          expectedStatus: "completed" | "failed" | "interrupted" | "cancelled",
        ) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                event.payload.ordinal === ordinal &&
                event.payload.status === expectedStatus,
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        const dispatch = (
          key: string,
          text: string,
          modelSelection: ModelSelection,
          queue = false,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:handoff:${key}`),
            threadId,
            messageId: MessageId.make(`message:handoff:${key}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:handoff:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Interrupted provider handoff",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (returning) {
          yield* dispatch("initial", "Earlier successful request.", CODEX_MODEL_SELECTION);
          yield* waitForRun(1, "completed");
        }
        yield* dispatch("source", originalPrompt, sourceSelection);
        yield* Deferred.await(started);
        if (queued) {
          yield* dispatch("target", "Continue", targetSelection, true);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "queued",
          );
        }
        yield* Deferred.succeed(release, undefined);
        yield* waitForRun(sourceOrdinal, status);
        if (!queued) {
          yield* dispatch("target", "Continue", targetSelection);
        }
        yield* waitForRun(sourceOrdinal + 1, "completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const targetRun = projection.runs.at(-1)!;
        const handoff = projection.contextHandoffs.find(
          (candidate) => candidate.id === targetRun.contextHandoffId,
        );
        assert.isDefined(handoff);
        assert.equal(
          handoff?.strategy,
          returning ? "delta_since_target_last_seen" : "full_thread_summary",
        );
        assert.deepEqual(handoff?.coveredRunOrdinals, {
          from: sourceOrdinal,
          to: sourceOrdinal,
        });
        const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
        const history = yield* Ref.get(injectedHistory);
        const deliveredHistory = native ? yield* encodeJson(history) : delivered.text;
        assert.include(deliveredHistory, originalPrompt);
        assert.include(deliveredHistory, partialResponse);
        assert.include(deliveredHistory, `run-status=${status}`);
        if (native) {
          assert.equal(delivered.text, "Continue");
          assert.notInclude(deliveredHistory, '"text":"Continue"');
          assert.include(deliveredHistory, '"role":"assistant"');
          assert.include(deliveredHistory, '"role":"user"');
          assert.equal(handoff?.delivery?.status, "injected");
        } else {
          assert.include(delivered.text, "User message:\nContinue");
          assert.equal(handoff?.delivery?.status, "inline");
        }
        assert.notInclude(deliveredHistory, "Earlier successful request.");
        const startsBeforeReturn = (yield* Ref.get(capturedTurns)).length;
        yield* dispatch("back", "Finish the remaining work", sourceSelection);
        yield* waitForRun(sourceOrdinal + 2, broken ? "failed" : "completed");
        if (broken) {
          const source = (yield* Ref.get(capturedTurns)).find(
            (turn) => turn.modelSelection.instanceId === sourceSelection.instanceId,
          )!;
          const after = yield* orchestrator.getThreadProjection(threadId);
          const returningRun = after.runs.at(-1)!;
          assert.lengthOf(yield* Ref.get(capturedTurns), startsBeforeReturn);
          assert.isNull(returningRun.startedAt);
          assert.equal(
            after.providerThreads.find((row) => row.id === source.providerThreadId)?.nativeThreadRef
              ?.nativeId,
            source.nativeThreadId,
          );
        } else {
          const back = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.notInclude(back.text, originalPrompt);
          assert.notInclude(back.text, partialResponse);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${status}-${queued}-${returning}`,
              runtimePolicyOverride: {
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #15993 t3_worktree_handoff releases the Claude session that runs it. Nothing
  // was left to report how the call ended, so it stayed running and the thread stayed Waiting.
  it.live("completes the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const worktreePath = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const scenarioThreadId = ThreadId.make(`thread:${key}`);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: {
            id: toolCallId,
            toolName: "mcp__t3-code__t3_worktree_handoff",
          },
          backgroundTasksEndWithProcess: true,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId: scenarioThreadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Tool call releases its session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const toolCallRunning = yield* awaitEvent(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === toolCallId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:message`),
          threadId: scenarioThreadId,
          messageId: MessageId.make(`message:${key}`),
          text: "Release this session",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* Fiber.join(toolCallRunning);

        // The handoff completes the run even if the detach is still closing the session.
        const runSettled = yield* awaitEvent(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:${key}:release`),
          threadId: scenarioThreadId,
          branch: `t3/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        });
        yield* worker.drain();
        yield* Fiber.join(runSettled);
        // A drain cannot join the detach if the daemon already claimed it.
        yield* Deferred.await(detached);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const toolCall = projection.turnItems.find((item) => item.id === toolCallId);
        assert.equal(toolCall?.status, "completed");
        assert.isNotNull(toolCall?.completedAt);
        assert.deepEqual(
          derivePendingBackgroundWork({
            latestRun: projection.runs.at(-1),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
          [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name: key }, layerRegistry, {
            onSessionDetached: ({ threadId }) =>
              threadId === scenarioThreadId
                ? Deferred.succeed(detached, undefined).pipe(Effect.asVoid)
                : Effect.void,
          }),
        ),
      );
    }),
  );

  it.live("checks the queued provider's capability while the current provider stays running", () =>
    Effect.gen(function* () {
      for (const scenario of [
        { activeSupportsQueue: false, selectedSupportsQueue: true },
        { activeSupportsQueue: true, selectedSupportsQueue: false },
      ]) {
        const key = `active-${scenario.activeSupportsQueue}-selected-${scenario.selectedSupportsQueue}`;
        const cwd = yield* checkpointWorkspace(`queued-capability-${key}`);
        yield* reuseWorkspace(`queued-capability-${key}`, cwd);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const scenarioThreadId = ThreadId.make(`thread:queued-capability:${key}`);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: {
              ...CodexProviderCapabilities,
              turns: {
                ...CodexProviderCapabilities.turns,
                supportsQueuedMessages: scenario.activeSupportsQueue,
              },
            },
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: {
              ...ClaudeProviderCapabilities,
              turns: {
                ...ClaudeProviderCapabilities.turns,
                supportsQueuedMessages: scenario.selectedSupportsQueue,
              },
            },
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-capability:create:${key}`),
            threadId: scenarioThreadId,
            projectId: ProjectId.make(`project:queued-capability:${key}`),
            title: "Queued capability",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-capability:first:${key}`),
            threadId: scenarioThreadId,
            messageId: MessageId.make(`message:queued-capability:first:${key}`),
            text: "Current Codex turn",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(started);
          yield* worker.drain();
          const queue = orchestrator
            .dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:queued-capability:claude:${key}`),
              threadId: scenarioThreadId,
              messageId: MessageId.make(`message:queued-capability:claude:${key}`),
              text: "Queued Claude turn",
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              modelSelectionExplicit: true,
              dispatchMode: { type: "queue_after_active" },
            })
            .pipe(withOwnerSelectionIngress);
          if (scenario.selectedSupportsQueue) {
            yield* queue;
          } else {
            const error = yield* queue.pipe(Effect.flip);
            assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
            assert.instanceOf(error.cause, CommandPolicyCapabilityUnsupportedError);
            assert.equal(error.cause.capability, "queued_messages");
          }
          const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            scenario.selectedSupportsQueue ? ["running", "queued"] : ["running"],
          );
          assert.deepEqual(projection.runs[0]?.modelSelection, CODEX_MODEL_SELECTION);
          assert.equal(
            projection.thread.activeProviderThreadId,
            projection.runs[0]?.providerThreadId,
          );
          assert.deepEqual(
            projection.thread.modelSelection,
            scenario.selectedSupportsQueue ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `queued-capability-${key}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }
    }),
  );

  const steerProviderSwitchHarness = Effect.fn("steerProviderSwitchHarness")(function* (
    key: string,
    holdOpenSession?: Deferred.Deferred<void>,
  ) {
    const cwd = yield* checkpointWorkspace(`steer-provider-switch-${key}`);
    yield* reuseWorkspace(`steer-provider-switch-${key}`, cwd);
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const threadId = ThreadId.make(`thread:steer-provider-switch:${key}`);
    const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
      makeTestAdapter({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        driver: CLAUDE_DRIVER,
        capabilities: ClaudeProviderCapabilities,
        modelSelection: CLAUDE_MODEL_SELECTION,
        responseByRunOrdinal: { 1: "Claude finished the current turn" },
        capturedTurns,
        holdFirstTurn: started,
        releaseFirstTurn: release,
        ...(holdOpenSession === undefined ? {} : { holdOpenSession }),
      }),
      makeTestAdapter({
        instanceId: CODEX_MODEL_SELECTION.instanceId,
        driver: CODEX_DRIVER,
        capabilities: CodexProviderCapabilities,
        modelSelection: CODEX_MODEL_SELECTION,
        responseByRunOrdinal: { 2: "Codex continued" },
        capturedTurns,
      }),
    ]);
    const layer = ProviderReplayHarness.layerWithRegistry(
      {
        name: `steer-provider-switch-${key}`,
        runtimePolicyOverride: {
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      },
      layerRegistry,
    );
    const startClaudeTurn = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:create`),
        threadId,
        projectId: ProjectId.make(`project:steer-provider-switch:${key}`),
        title: "Steer provider switch",
        modelSelection: CLAUDE_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:first`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:first`),
        text: "Current Claude turn",
        attachments: [],
        modelSelection: CLAUDE_MODEL_SELECTION,
        dispatchMode: { type: "start_immediately" },
      });
    });
    const markClaudeTurnRunning = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const [claudeRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:steer-provider-switch:${key}:first-turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: claudeRun!.id,
            nodeId: claudeRun!.rootNodeId!,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              // The adapter's own turn id, so its completion ends this turn.
              id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${threadId}:1`),
              providerThreadId: claudeRun!.providerThreadId!,
              nodeId: claudeRun!.rootNodeId!,
              runAttemptId: claudeRun!.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    });
    const steerToCodex = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:codex`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:codex`),
        text: "Continue with Codex",
        attachments: [],
        modelSelection: CODEX_MODEL_SELECTION,
        deliveryIntent: "steer",
        dispatchMode: { type: "start_immediately" },
      });
    });
    return {
      threadId,
      started,
      release,
      capturedTurns,
      layer,
      startClaudeTurn,
      markClaudeTurnRunning,
      steerToCodex,
    };
  });

  it.live("stops a Claude turn for a /goal steered into it with another provider", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("goal");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // An explicit steer without a delivery intent, as thread tools send it.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:steer-provider-switch:goal:codex"),
          threadId: harness.threadId,
          messageId: MessageId.make("message:steer-provider-switch:goal:codex"),
          text: "/goal all tests pass",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "steer_active", targetRunId: claudeRun!.id },
        });
        const projection = yield* orchestrator.getThreadProjection(harness.threadId);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === claudeRun!.id,
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.providerInstanceId]),
          [
            ["running", CLAUDE_MODEL_SELECTION.instanceId],
            ["queued", CODEX_MODEL_SELECTION.instanceId],
          ],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  // regression: #32891 a steer that Stop already reached is refused, not queued
  it.live("refuses a provider switch steered into a Claude turn that Stop reached", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:steer-provider-switch:after-stop:stop"),
          threadId: harness.threadId,
          runId: claudeRun!.id,
        });
        // An explicit target-run steer after Stop is refused, not queued.
        const error = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:steer-provider-switch:after-stop:explicit-codex"),
            threadId: harness.threadId,
            messageId: MessageId.make("message:steer-provider-switch:after-stop:explicit-codex"),
            text: "Continue with Codex",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            deliveryIntent: "steer",
            dispatchMode: { type: "steer_active", targetRunId: claudeRun!.id },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(harness.threadId)).runs.map(
            (run) => run.providerInstanceId,
          ),
          [CLAUDE_MODEL_SELECTION.instanceId],
        );
        // A user composer steer in the same Stop window queues behind the stopping Claude turn.
        yield* harness.steerToCodex;
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(harness.threadId)).runs.map((run) => [
            run.status,
            run.providerInstanceId,
          ]),
          [
            ["running", CLAUDE_MODEL_SELECTION.instanceId],
            ["queued", CODEX_MODEL_SELECTION.instanceId],
          ],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("hands completed Grok steering context to earlier queued Codex and later Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-steer-provider-switch");
      yield* reuseWorkspace("queued-steer-provider-switch", cwd);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Codex queued response" },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 3: "Claude queued response" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: GROK_MODEL_SELECTION.instanceId,
          driver: GROK_DRIVER,
          capabilities: AcpProviderCapabilities,
          modelSelection: GROK_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Grok steered response" },
          capturedTurns,
        }),
      ]);
      const queuedThreadId = ThreadId.make("thread:queued-steer-provider-switch");
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (
          key: string,
          modelSelection: ModelSelection,
          dispatchMode: Extract<
            OrchestrationV2Command,
            { readonly type: "message.dispatch" }
          >["dispatchMode"],
          creationSource: "web" | "server" | "mcp",
        ) => {
          const command = orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: creationSource === "web" ? "user" : "agent",
            creationSource,
            commandId: CommandId.make(`command:queued-steer-provider-switch:${key}`),
            threadId: queuedThreadId,
            messageId: MessageId.make(`message:queued-steer-provider-switch:${key}`),
            text: `Prompt ${key}`,
            attachments: [],
            modelSelection,
            dispatchMode,
          });
          return creationSource === "web" ? command.pipe(withOwnerSelectionIngress) : command;
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-steer-provider-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-steer-provider-switch"),
          title: "Queued steer provider switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* dispatch("first", CODEX_MODEL_SELECTION, { type: "start_immediately" }, "web");
        yield* Deferred.await(started);
        yield* worker.drain();
        // The server's queued selections remain pinned while an agent steers the running turn.
        yield* dispatch(
          "codex-queued",
          CODEX_MODEL_SELECTION,
          { type: "queue_after_active" },
          "server",
        );
        yield* dispatch(
          "claude-queued",
          CLAUDE_MODEL_SELECTION,
          { type: "queue_after_active" },
          "server",
        );
        const beforeSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          beforeSteer.runs.map((run) => run.status),
          ["running", "queued", "queued"],
        );
        assert.equal(beforeSteer.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(beforeSteer.contextHandoffs, 0);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-steer-provider-switch:first-turn-running"),
              type: "provider-turn.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("provider-turn:queued-steer-provider-switch:first"),
                providerThreadId: beforeSteer.runs[0]!.providerThreadId!,
                nodeId: beforeSteer.runs[0]!.rootNodeId!,
                runAttemptId: beforeSteer.runs[0]!.activeAttemptId!,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const queuedClaudeCompleted = yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === beforeSteer.runs[2]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* dispatch(
          "grok-steer",
          GROK_MODEL_SELECTION,
          { type: "steer_active", targetRunId: beforeSteer.runs[0]!.id },
          "mcp",
        );
        const afterSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(afterSteer.thread.modelSelection, GROK_MODEL_SELECTION);
        const interruptedTurn = afterSteer.providerTurns.find(
          (turn) => turn.runAttemptId === beforeSteer.runs[0]?.activeAttemptId,
        )!;
        const interruptedAttempt = afterSteer.attempts.find(
          (attempt) => attempt.id === beforeSteer.runs[0]?.activeAttemptId,
        )!;
        const interruptedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-steer-provider-switch:first-turn-interrupted"),
              type: "provider-turn.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: interruptedAt,
              payload: {
                ...interruptedTurn,
                status: "interrupted",
                completedAt: interruptedAt,
              },
            },
            {
              id: EventId.make("event:queued-steer-provider-switch:first-attempt-interrupted"),
              type: "run-attempt.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: interruptedAt,
              payload: {
                ...interruptedAttempt,
                status: "interrupted",
                completedAt: interruptedAt,
              },
            },
          ],
        });
        yield* worker.drain();
        yield* Fiber.join(queuedClaudeCompleted);
        return yield* orchestrator.getThreadProjection(queuedThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-steer-provider-switch",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [GROK_MODEL_SELECTION.instanceId, "completed"],
          [CODEX_MODEL_SELECTION.instanceId, "completed"],
          [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
        ],
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        turns.map((turn) => turn.driver),
        [CODEX_DRIVER, GROK_DRIVER, CODEX_DRIVER, CLAUDE_DRIVER],
      );
      assert.include(turns[2]?.text ?? "", "Grok steered response");
      assert.include(turns[3]?.text ?? "", "Grok steered response");
      assert.include(turns[3]?.text ?? "", "Codex queued response");
      assert.deepEqual(
        projection.contextHandoffs.map((handoff) => handoff.targetRunId),
        [projection.runs[0]?.id, projection.runs[1]?.id, projection.runs[2]?.id],
      );
    }),
  );

  it.live.each([
    {
      name: "resumes a queued account switch without requiring a portable handoff",
      released: true,
    },
  ])("$name", ({ released }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-account-switch");
      yield* reuseWorkspace("queued-account-switch", cwd);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destinationSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const retiredSources = yield* Ref.make<
        ReadonlyArray<OrchestrationV2ProviderThread["nativeThreadRef"]>
      >([]);
      const started = yield* Deferred.make<void>();
      const alternateSelection: ModelSelection = {
        ...CODEX_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("codex-alternate"),
      };
      const alternateCapabilities = {
        ...CodexProviderCapabilities,
        canConsumeHandoffSummaries: false,
      };
      const adapters = [
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          beforeWriterRetirement: (source) =>
            Ref.update(retiredSources, (seen) => [...seen, source.nativeThreadRef]).pipe(
              Effect.andThen(
                released
                  ? Effect.void
                  : new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CODEX_DRIVER,
                      detail: "The source thread never closed.",
                    }),
              ),
            ),
        }),
        makeTestAdapter({
          instanceId: alternateSelection.instanceId,
          driver: CODEX_DRIVER,
          capabilities: alternateCapabilities,
          modelSelection: alternateSelection,
          responseByRunOrdinal: { 2: "Alternate account complete" },
          capturedTurns,
          runtimeStarts: destinationSessions,
        }),
      ];
      const layerRegistry = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed(adapter);
          },
          list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
          getMetadata: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed({
                  driver: CODEX_DRIVER,
                  continuationKey: "codex:shared-native-account-history",
                  enabled: true,
                  capabilities:
                    instanceId === alternateSelection.instanceId
                      ? alternateCapabilities
                      : CodexProviderCapabilities,
                });
          },
        }),
      );
      const queuedThreadId = ThreadId.make("thread:queued-account-switch");
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-account-switch"),
          title: "Queued account switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:first"),
          threadId: queuedThreadId,
          messageId: MessageId.make("message:queued-account-switch:first"),
          text: "First account turn",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:queued-account-switch:second"),
            threadId: queuedThreadId,
            messageId: MessageId.make("message:queued-account-switch:second"),
            text: "Alternate account turn",
            attachments: [],
            modelSelection: alternateSelection,
            modelSelectionExplicit: true,
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(withOwnerSelectionIngress);
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.deepEqual(queued.thread.modelSelection, alternateSelection);
        assert.deepEqual(queued.runs[0]?.modelSelection, CODEX_MODEL_SELECTION);
        assert.equal(queued.thread.activeProviderThreadId, queued.runs[0]?.providerThreadId);
        const sourceNativeRef =
          queued.providerThreads.find(
            (providerThread) => providerThread.id === queued.runs[0]?.providerThreadId,
          )?.nativeThreadRef ?? null;
        assert.isNotNull(sourceNativeRef);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-account-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[1]?.id &&
              event.event.payload.status === (released ? "completed" : "failed"),
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const startEffects = (yield* outbox.listByThreadId(queuedThreadId)).filter(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === queued.runs[1]!.id,
        );
        assert.lengthOf(startEffects, 1);
        assert.deepEqual(yield* Ref.get(retiredSources), [sourceNativeRef]);
        const delivered = yield* orchestrator.getThreadProjection(queuedThreadId);
        const targetNativeRef = delivered.providerThreads.find(
          (providerThread) => providerThread.id === delivered.runs[1]?.providerThreadId,
        )?.nativeThreadRef;
        assert.deepEqual(targetNativeRef, sourceNativeRef);
        return delivered;
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-account-switch",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [CODEX_MODEL_SELECTION.instanceId, "completed"],
          [alternateSelection.instanceId, released ? "completed" : "failed"],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 0);
      assert.deepEqual(
        (yield* Ref.get(capturedTurns)).map((turn) => turn.text),
        released ? ["First account turn", "Alternate account turn"] : ["First account turn"],
      );
      assert.lengthOf(yield* Ref.get(destinationSessions), released ? 1 : 0);
    }),
  );

  it.live("finishes earlier queued Codex turns before handing context to queued Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-provider-switch");
      yield* reuseWorkspace("queued-provider-switch", cwd);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {
            1: "Codex current turn complete",
            2: "Codex first queued turn complete",
            3: "Codex second queued turn complete",
          },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 4: "Claude turn complete" },
          capturedTurns,
        }),
      ]);
      const queuedThreadId = ThreadId.make("thread:queued-provider-switch");
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const dispatch = (ordinal: number, modelSelection: ModelSelection) => {
          const first = ordinal === 1;
          const command = orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: first ? "user" : "agent",
            creationSource: first ? "web" : "server",
            commandId: CommandId.make(`command:queued-provider-switch:${ordinal}`),
            threadId: queuedThreadId,
            messageId: MessageId.make(`message:queued-provider-switch:${ordinal}`),
            text: `Prompt ${ordinal}`,
            attachments: [],
            modelSelection,
            dispatchMode: {
              type: first ? "start_immediately" : "queue_after_active",
            },
          });
          return first ? command.pipe(withOwnerSelectionIngress) : command;
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-provider-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-provider-switch"),
          title: "Queued provider switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* dispatch(1, CODEX_MODEL_SELECTION);
        yield* Deferred.await(started);
        yield* dispatch(2, CODEX_MODEL_SELECTION);
        yield* dispatch(3, CODEX_MODEL_SELECTION);
        yield* dispatch(4, CLAUDE_MODEL_SELECTION);
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued", "queued", "queued"],
        );
        assert.equal(queued.thread.activeProviderThreadId, queued.runs[0]?.providerThreadId);
        assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(queued.contextHandoffs, 0);
        const activeSession = queued.providerSessions.find(
          (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
        );
        assert.isDefined(activeSession);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            ...(["stopped", "error"] as const).map((status) => ({
              id: EventId.make(`event:queued-provider-switch:dead-session:${status}`),
              type: "provider-session.updated" as const,
              threadId: queuedThreadId,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                ...activeSession!,
                id: ProviderSessionId.make(`provider-session:queued-provider-switch:${status}`),
                status,
              },
            })),
            {
              id: EventId.make("event:queued-provider-switch:first-response"),
              type: "turn-item.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              nodeId: queued.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:queued-provider-switch:first-response"),
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                nodeId: queued.runs[0]!.rootNodeId!,
                providerThreadId: queued.runs[0]!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("message:queued-provider-switch:first-response"),
                text: "Codex current turn complete",
                streaming: false,
              },
            },
            {
              id: EventId.make("event:queued-provider-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[3]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const detachEvents = yield* eventSink.stream({ threadId: queuedThreadId }).pipe(
          Stream.filter((stored) => stored.event.type === "provider-session.detached"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(
          detachEvents[0]?.event.type === "provider-session.detached"
            ? detachEvents[0].event.payload.providerSessionId
            : null,
          activeSession?.id,
        );
        const effects = yield* effectOutbox.listByThreadId(queuedThreadId);
        const promotedStart = effects.find(
          ({ request }) =>
            request.type === "provider-turn.start" && request.runId === queued.runs[3]?.id,
        );
        assert.isDefined(promotedStart);
        assert.equal(promotedStart!.status, "succeeded");
        // The promoted start owns retirement at normal admission, before starting Claude.
        assert.equal(detachEvents[0]?.event.runId, queued.runs[3]?.id);
        assert.equal(
          detachEvents[0]?.event.type === "provider-session.detached"
            ? detachEvents[0].event.payload.reason
            : null,
          "Selection changed at normal run admission.",
        );
        assert.isFalse(
          effects.some(
            (effect) =>
              effect.commandId === promotedStart!.commandId &&
              effect.request.type === "provider-session.detach",
          ),
        );
        return yield* orchestrator.getThreadProjection(queuedThreadId);
      }).pipe(
        Effect.provide(
          Layer.merge(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-provider-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
              { databaseLayer: layerDatabase },
            ),
            layerOutboxProvided,
          ),
        ),
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          ["codex", "completed"],
          ["codex", "completed"],
          ["codex", "completed"],
          ["claudeAgent", "completed"],
        ],
      );
      assert.deepEqual(
        turns.map((turn) => [turn.driver, turn.text.includes("Prompt 4")]),
        [
          ["codex", false],
          ["codex", false],
          ["codex", false],
          ["claudeAgent", true],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 1);
      assert.equal(projection.contextHandoffs[0]?.targetRunId, projection.runs[3]?.id);
      const handoffItem = projection.turnItems.find(
        (item) => item.type === "handoff" && item.runId === projection.runs[3]?.id,
      );
      assert.equal(
        handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
        projection.contextHandoffs[0]?.id,
      );
      const queuedUserItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.runId === projection.runs[3]?.id,
      );
      assert.isBelow(handoffItem?.ordinal ?? Infinity, queuedUserItem?.ordinal ?? -Infinity);
      assert.include(
        handoffItem?.type === "handoff" ? handoffItem.summary : "",
        "Codex second queued turn complete",
      );
      assert.include(turns[3]?.text ?? "", "Codex current turn complete");
      assert.include(turns[3]?.text ?? "", "Codex first queued turn complete");
      assert.include(turns[3]?.text ?? "", "Codex second queued turn complete");
    }),
  );

  // regression: #21314 a queued PR update must follow the provider that took over the thread
  it.live.each([
    ["automatic", "Claude"],
    ["queue.resume", "compatible Codex"],
    ["queue.resume", "broken compatible Codex"],
  ] as const)(
    "handles a queued PR update on the current provider through %s (%s)",
    ([delivery, target]) =>
      Effect.gen(function* () {
        const scenarioName = `pr-wake-${delivery}-${target}`.replace(/[^a-z0-9_-]+/gi, "-");
        const cwd = yield* checkpointWorkspace(scenarioName);
        yield* reuseWorkspace(scenarioName, cwd);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const compatible = target !== "Claude";
        const broken = target === "broken compatible Codex";
        const generation = yield* Ref.make(0);
        const selection = {
          ...(compatible
            ? { ...CODEX_MODEL_SELECTION, instanceId: ProviderInstanceId.make("codex-alternate") }
            : CLAUDE_MODEL_SELECTION),
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const targetCapabilities = compatible
          ? {
              ...CodexProviderCapabilities,
              context: {
                ...CodexProviderCapabilities.context,
                canConsumeHandoffSummaries: broken,
              },
            }
          : ClaudeProviderCapabilities;
        const adapters = [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
            releaseFirstTurn: release,
            failedRunOrdinals: new Set([1]),
            ...(broken
              ? { brokenRunOrdinals: new Set([1]), nativeThreadGeneration: generation }
              : {}),
            failure: makeProviderFailure({
              message: "Usage limit reached",
              class: "usage_limit",
              code: "usage_limit",
            }),
          }),
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: compatible ? CODEX_DRIVER : CLAUDE_DRIVER,
            capabilities: targetCapabilities,
            modelSelection: selection,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(broken
              ? { brokenRunOrdinals: new Set<number>(), nativeThreadGeneration: generation }
              : {}),
          }),
        ];
        const layerRegistry = compatible
          ? Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: (instanceId) => {
                  const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                },
                list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                getMetadata: (instanceId) =>
                  Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: "codex:shared-native-account-history",
                    enabled: true,
                    capabilities:
                      instanceId === selection.instanceId
                        ? targetCapabilities
                        : CodexProviderCapabilities,
                  }),
              }),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (text: string, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              threadId,
              text,
              modelSelection,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "PR wake",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("Original work", CODEX_MODEL_SELECTION);
          yield* Deferred.await(started);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake"),
            messageId: MessageId.make("wake"),
            threadId,
            text: "Review the new PR comments",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "New PR comments",
            },
          });
          const [active, wake] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          assert.isDefined(active);
          assert.isDefined(wake);
          assert.equal(wake.status, "queued");
          yield* Deferred.succeed(release, undefined);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === active.id &&
                event.payload.status === "failed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();

          if (delivery === "automatic") {
            yield* dispatch("Take over the work", selection);
          } else {
            yield* orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("select"),
              threadId,
              modelSelection: selection,
            });
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("resume"),
              threadId,
            });
          }
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === wake.id &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const turns = yield* Ref.get(capturedTurns);
          const delivered = after.runs.find((run) => run.id === wake.id)!;
          if (broken) {
            // Exact writer retirement is missing for the unavailable native
            // conversation. The PR update remains visible without a replay.
            assert.lengthOf(turns, 1);
            assert.equal(delivered.status, "failed");
            assert.isNull(delivered.startedAt);
            assert.deepEqual(after.thread.modelSelection, selection);
            assert.equal(
              after.messages.find((message) => message.id === delivered.userMessageId)?.text,
              "Review the new PR comments",
            );
            assert.equal(
              after.providerThreads.find((row) => row.id === turns[0]!.providerThreadId)
                ?.nativeThreadRef?.nativeId,
              turns[0]!.nativeThreadId,
            );
            return;
          }
          assert.lengthOf(turns, delivery === "automatic" ? 3 : 2);
          const executed = turns.at(-1)!;
          assert.equal(executed.driver, compatible ? CODEX_DRIVER : CLAUDE_DRIVER);
          assert.include(executed.text, "Review the new PR comments");
          assert.deepEqual(executed.modelSelection, selection);
          assert.deepEqual(after.thread.modelSelection, selection);
          assert.equal(delivered.status, "completed");
          assert.deepEqual(delivered.modelSelection, selection);
          assert.equal(delivered.providerInstanceId, selection.instanceId);
          assert.equal(delivered.providerThreadId, executed.providerThreadId);
          assert.equal(after.thread.activeProviderThreadId, delivered.providerThreadId);
          if (delivery === "automatic") {
            assert.equal(executed.providerThreadId, turns[1]!.providerThreadId);
            assert.equal(executed.nativeThreadId, turns[1]!.nativeThreadId);
          }
          if (compatible) {
            assert.equal(executed.nativeThreadId, turns[0]!.nativeThreadId);
            assert.isEmpty(after.contextHandoffs);
          }
          assert.equal(
            after.providerThreads.find((entry) => entry.id === delivered.providerThreadId)
              ?.providerInstanceId,
            selection.instanceId,
          );
          assert.equal(
            after.turnItems.find(
              (entry) => entry.type === "notification" && entry.runId === wake.id,
            )?.providerThreadId,
            delivered.providerThreadId,
          );
          const attempt = after.attempts.find((entry) => entry.id === delivered.activeAttemptId);
          const root = after.nodes.find((entry) => entry.id === delivered.rootNodeId);
          assert.equal(attempt?.providerInstanceId, selection.instanceId);
          assert.equal(attempt?.providerThreadId, delivered.providerThreadId);
          assert.equal(root?.providerThreadId, delivered.providerThreadId);
          assert.equal(
            after.checkpointScopes.find((entry) => entry.id === root?.checkpointScopeId)
              ?.providerThreadId,
            delivered.providerThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: scenarioName, runtimePolicyOverride: { cwd } },
              layerRegistry,
            ),
          ),
        );
      }),
  );
});
