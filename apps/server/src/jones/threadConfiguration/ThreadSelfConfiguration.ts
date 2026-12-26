import { CommandId, EventId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_SELF_CONFIGURATION_APPLICATION,
  type LiveCodexServiceTierInput,
  type LiveCodexServiceTierResult,
  ThreadSelfConfigurationInput,
  type ThreadSelfConfigurationResult,
  type ThreadConfigurationEvidence,
  type ThreadExecutionPrecondition,
} from "@t3tools/contracts/jones/threadSelfConfiguration";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { makeOwnerSelectionStore } from "./ownerSelectionStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Locks from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Switch from "../../orchestration-v2/ProviderSwitchService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Registry from "../../provider/ProviderRegistry.ts";
import * as Settings from "../../serverSettings.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import {
  nativeCreationCanonicalJson as canonical,
  nativeCreationSha256 as digest,
} from "../nativeCreation/NativeCreationPreparation.ts";
import { selectionAdmissionReason } from "./selectionAdmission.ts";
import { readSelectionEventRevision } from "./selectionRevision.ts";
import { liveTierTarget } from "./liveServiceTier.ts";

export class ThreadSelfConfigurationError extends Schema.TaggedError<ThreadSelfConfigurationError>()(
  "ThreadSelfConfigurationError",
  {
    reason: Schema.Literals([
      "caller_unavailable",
      "execution_changed",
      "configuration_changed",
      "request_conflict",
      "provider_unavailable",
      "invalid_selection",
      "continuation_rejected",
      "state_unavailable",
    ]),
  },
) {}

export interface ThreadSelfConfigurationCommitContext {
  readonly revalidate: () => Effect.Effect<
    ReadonlyArray<OrchestrationV2DomainEvent>,
    ThreadSelfConfigurationError
  >;
}

export class ThreadSelfConfiguration extends Context.Service<
  ThreadSelfConfiguration,
  {
    readonly read: (
      threadId: ThreadId,
      scope: McpInvocationScope,
    ) => Effect.Effect<ThreadConfigurationEvidence, ThreadSelfConfigurationError>;
    readonly save: (
      input: ThreadSelfConfigurationInput,
      scope: McpInvocationScope,
    ) => Effect.Effect<ThreadSelfConfigurationResult, ThreadSelfConfigurationError>;
    readonly applyLiveServiceTier: (
      input: LiveCodexServiceTierInput,
      scope: McpInvocationScope,
    ) => Effect.Effect<LiveCodexServiceTierResult, ThreadSelfConfigurationError>;
  }
>()("t3/jones/threadConfiguration/ThreadSelfConfiguration") {}

const isConfigurationError = Schema.is(ThreadSelfConfigurationError);
const commandType = "jones.thread.self-configure";
const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* Projections.ProjectionStoreV2;
  const sessions = yield* Sessions.ProviderSessionManagerV2;
  const locks = yield* Locks.ThreadCommandExecutor;
  const registry = yield* Effect.serviceOption(Registry.ProviderRegistry);
  const settings = yield* Settings.ServerSettingsService;
  const transitions = yield* Switch.ProviderSwitchServiceV2;
  const orchestrator = Option.getOrUndefined(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
  );
  const sql = yield* SqlClient.SqlClient;
  const ownerSelections = makeOwnerSelectionStore(sql, makeJonesTablePresence(sql));
  const crypto = yield* SecureRandom.SecureRandom;
  const generationNamespace = yield* crypto.uuidV4();
  let nextGeneration = 0;
  const residentGenerations = new WeakMap<object, string>();
  const revision = Effect.fn("ThreadSelfConfiguration.revision")(function* (threadId: ThreadId) {
    const events = yield* readSelectionEventRevision(sql, threadId);
    const owner = yield* ownerSelections.read(threadId);
    return Math.max(events, owner?.resultSequence ?? 0);
  });
  const snapshot = Effect.fn("ThreadSelfConfiguration.snapshot")(function* (
    threadId: ThreadId,
    scope: McpInvocationScope,
  ) {
    const projection = yield* projections.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "providerThreads",
      "providerSessions",
    ]);
    const run = projection.runs.find((run) =>
      ["starting", "running", "waiting"].includes(run.status),
    );
    const provider = projection.providerThreads.find(
      (provider) => provider.id === run?.providerThreadId,
    );
    const caller = scope.thread;
    const attached =
      caller?.threadId === threadId &&
      provider?.providerSessionId != null &&
      provider.providerInstanceId === caller.providerInstanceId &&
      (yield* sessions.isMcpCallerAttached({
        threadId,
        providerSessionId: provider.providerSessionId,
        providerInstanceId: caller.providerInstanceId,
        mcpCredentialId: caller.providerSessionId,
      }));
    const resident =
      attached && provider?.providerSessionId != null
        ? yield* sessions.get(provider.providerSessionId, { touchActivity: false })
        : Option.none();
    // Fence the actual resident object even when an adapter has no native attestation.
    // This nonce is execution authority, never evidence of provider model or options.
    const residentGeneration = Option.isSome(resident)
      ? yield* Effect.sync(() => {
          let generation = residentGenerations.get(resident.value);
          if (generation === undefined) {
            generation = generationNamespace + ":" + ++nextGeneration;
            residentGenerations.set(resident.value, generation);
          }
          return generation;
        })
      : null;
    const precondition: ThreadExecutionPrecondition | null =
      residentGeneration !== null &&
      run?.activeAttemptId != null &&
      provider?.providerSessionId != null
        ? {
            runId: run.id,
            attemptId: run.activeAttemptId,
            providerThreadId: provider.id,
            providerSessionId: provider.providerSessionId,
            runtimeGeneration: `resident:${residentGeneration}:native:${provider.runtimeIdentity?.runtimeGeneration ?? "unavailable"}`,
          }
        : null;
    const evidence: ThreadConfigurationEvidence = {
      configurationRevision: yield* revision(threadId),
      savedSelection: projection.thread.modelSelection,
      executionPrecondition: precondition,
      currentExecution:
        run === undefined
          ? null
          : {
              runId: run.id,
              attemptId: run.activeAttemptId,
              requestedSelection: run.modelSelection,
              providerObservation: provider?.runtimeIdentity ?? null,
              // Codex reports thread settings in providerObservation. Its turn result has no effort.
              reasoningEffortObservation: "unavailable",
            },
    };
    return { projection, evidence };
  }, sql.withTransaction);
  const read = (threadId: ThreadId, scope: McpInvocationScope) =>
    snapshot(threadId, scope).pipe(
      Effect.map(({ evidence }) => evidence),
      // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
      Effect.mapError(() => new ThreadSelfConfigurationError({ reason: "state_unavailable" })),
    );
  const save = Effect.fn("ThreadSelfConfiguration.save")(
    function* (input: ThreadSelfConfigurationInput, scope: McpInvocationScope) {
      const caller = scope.thread;
      if (
        caller === undefined ||
        scope.client !== undefined ||
        !scope.capabilities.has("orchestration")
      )
        return yield* new ThreadSelfConfigurationError({ reason: "caller_unavailable" });
      const threadId = caller.threadId;
      const commandId = CommandId.make(
        `jones:self-configure:${digest(canonical({ version: 1, environmentId: scope.environmentId, threadId, clientRequestId: input.clientRequestId }))}`,
      );
      const eventId = EventId.make(
        `event:${commandId}:${digest(canonical({ version: 1, input }))}`,
      );
      return yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const stored = yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect);
          if (stored.length > 0) {
            const event = stored[0]!.event;
            if (
              stored.length !== 1 ||
              event.id !== eventId ||
              (event.type !== "thread.model-selection-updated" &&
                event.type !== "thread.provider-switched")
            )
              return yield* new ThreadSelfConfigurationError({ reason: "request_conflict" });
            return {
              acceptance: {
                threadId,
                sequence: stored[0]!.sequence,
                committedSelection: event.payload.modelSelection,
                protectedExecution: input.executionPrecondition,
                application: "subsequently_admitted_inheriting_runs" as const,
                applicationMessage: THREAD_SELF_CONFIGURATION_APPLICATION,
              },
              freshObservation: yield* read(threadId, scope),
            } satisfies ThreadSelfConfigurationResult;
          }
          const initial = yield* snapshot(threadId, scope);
          const validate = Effect.fn("ThreadSelfConfiguration.validate")(
            function* () {
              const current = yield* snapshot(threadId, scope);
              if (
                current.projection.thread.archivedAt !== null ||
                current.projection.thread.deletedAt !== null ||
                current.evidence.executionPrecondition === null ||
                canonical(current.evidence.executionPrecondition) !==
                  canonical(input.executionPrecondition)
              )
                return yield* new ThreadSelfConfigurationError({ reason: "execution_changed" });
              if (current.evidence.configurationRevision !== input.expectedConfigurationRevision)
                return yield* new ThreadSelfConfigurationError({ reason: "configuration_changed" });
            },
            Effect.mapError((error) =>
              isConfigurationError(error)
                ? error
                : new ThreadSelfConfigurationError({ reason: "state_unavailable" }),
            ),
          );
          yield* validate();
          if (Option.isNone(registry))
            return yield* new ThreadSelfConfigurationError({ reason: "provider_unavailable" });
          const providers = yield* registry.value.getProviders;
          const config = yield* settings.getSettings;
          const admissionReason = selectionAdmissionReason({
            providers,
            selection: input.modelSelection,
            settings: config,
            projectId: initial.projection.thread.projectId,
          });
          if (admissionReason !== null)
            return yield* new ThreadSelfConfigurationError({ reason: admissionReason });
          yield* transitions
            .plan({ projection: initial.projection, targetModelSelection: input.modelSelection })
            .pipe(
              Effect.mapError(
                // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                () => new ThreadSelfConfigurationError({ reason: "continuation_rejected" }),
              ),
            );
          const now = yield* DateTime.now;
          const event: OrchestrationV2DomainEvent = {
            id: eventId,
            type:
              initial.projection.thread.providerInstanceId === input.modelSelection.instanceId
                ? "thread.model-selection-updated"
                : "thread.provider-switched",
            threadId,
            providerInstanceId: input.modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...initial.projection.thread,
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
              updatedAt: now,
            },
          };
          // Ordinary checkout decodes and digests this whole command, so forward
          // every authority field rather than only the IntentCommand identity.
          const ordinaryCheckoutCommand = {
            type: commandType,
            commandId,
            threadId,
            environmentId: scope.environmentId,
            input,
          };
          let refusal: ThreadSelfConfigurationError | undefined;
          const committed = yield* sink
            .commitCommand({
              commandId,
              threadId,
              commandType,
              ordinaryCheckoutCommand,
              acceptedAt: now,
              events: [event],
              effects: [],
              threadSelfConfiguration: {
                revalidate: Effect.fn("ThreadSelfConfiguration.revalidate")(
                  function* () {
                    yield* validate();
                    const current = yield* projections.getThread(threadId);
                    if (current === null)
                      return yield* new ThreadSelfConfigurationError({
                        reason: "execution_changed",
                      });
                    return [
                      {
                        ...event,
                        payload: {
                          ...current,
                          providerInstanceId: input.modelSelection.instanceId,
                          modelSelection: input.modelSelection,
                          updatedAt: now,
                        },
                      },
                    ];
                  },
                  Effect.mapError((error) =>
                    isConfigurationError(error)
                      ? error
                      : new ThreadSelfConfigurationError({ reason: "state_unavailable" }),
                  ),
                  Effect.tapError((error) =>
                    Effect.sync(() => {
                      refusal = error;
                    }),
                  ),
                ),
              },
            })
            .pipe(
              Effect.mapError(
                // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                () => refusal ?? new ThreadSelfConfigurationError({ reason: "state_unavailable" }),
              ),
            );
          if (!committed.committed)
            return yield* new ThreadSelfConfigurationError({ reason: "request_conflict" });
          return {
            acceptance: {
              threadId,
              sequence: committed.receipt.resultSequence,
              committedSelection: input.modelSelection,
              protectedExecution: input.executionPrecondition,
              application: "subsequently_admitted_inheriting_runs" as const,
              applicationMessage: THREAD_SELF_CONFIGURATION_APPLICATION,
            },
            freshObservation: yield* read(threadId, scope),
          } satisfies ThreadSelfConfigurationResult;
        }),
      );
    },
    Effect.mapError((error) =>
      isConfigurationError(error)
        ? error
        : new ThreadSelfConfigurationError({ reason: "state_unavailable" }),
    ),
  );
  const applyLiveServiceTier = Effect.fn("ThreadSelfConfiguration.applyLiveServiceTier")(
    function* (input: LiveCodexServiceTierInput, scope: McpInvocationScope) {
      const { threadId, runId, attemptId, serviceTier } = input;
      if (!scope.capabilities.has("orchestration") || scope.client?.linked === true)
        return yield* new ThreadSelfConfigurationError({ reason: "caller_unavailable" });
      const key = digest(canonical({ version: 1, input }));
      const commandId = CommandId.make(`jones:live-tier-continuation:${key}`);
      const messageId = MessageId.make(`jones:live-tier-continuation:${key}`);
      const base = { runId, attemptId, savedTier: serviceTier };
      const recorded = yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect);
      const accepted = recorded.find(
        ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
      );
      if (accepted !== undefined)
        return {
          ...base,
          liveRequest: "unsupported",
          providerObservedTier: null,
          rollover: "queued",
          continuation: { sequence: recorded.at(-1)!.sequence, messageId },
        } satisfies LiveCodexServiceTierResult;
      const readTarget = Effect.fn("ThreadSelfConfiguration.readLiveTierTarget")(function* () {
        const projection = yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "providerThreads",
        ]);
        const target = liveTierTarget(projection, input);
        const limit = yield* DispatchModeLimit;
        const startedModes = projection.attempts.find(({ id }) => id === attemptId)?.startedModes;
        if (
          target === null ||
          (limit !== undefined &&
            (exceededDispatchModeLimit(limit, target.thread) !== undefined ||
              (startedModes !== undefined &&
                exceededDispatchModeLimit(limit, startedModes) !== undefined))) ||
          (yield* revision(threadId)) !== input.expectedConfigurationRevision ||
          (yield* projections.hasRunInterruptRequest(threadId, runId))
        )
          return null;
        return { ...target, runs: projection.runs };
      });
      const native = yield* locks.withLock(
        threadId,
        Effect.scoped(
          Effect.gen(function* () {
            const target = yield* readTarget();
            if (target === null)
              return yield* new ThreadSelfConfigurationError({ reason: "execution_changed" });
            const resident = yield* sessions.get(target.providerSessionId, {
              touchActivity: false,
              controlScope: yield* Effect.scope,
            });
            if (Option.isNone(resident) || resident.value.driver !== "codex")
              return yield* new ThreadSelfConfigurationError({ reason: "execution_changed" });
            const apply = resident.value.applyLiveServiceTier;
            const liveRequest =
              apply === undefined
                ? ("unsupported" as const)
                : yield* apply({
                    providerThread: target.provider,
                    runId,
                    attemptId,
                    serviceTier,
                    configurationRevision: input.expectedConfigurationRevision,
                  });
            return { liveRequest, selection: target.thread.modelSelection };
          }),
        ),
      );
      if (native.liveRequest !== "unsupported" || input.onUnsupported === "leave_running")
        return {
          ...base,
          liveRequest: native.liveRequest,
          providerObservedTier: native.liveRequest === "confirmed" ? serviceTier : null,
          rollover:
            input.onUnsupported === "leave_running"
              ? "not_requested"
              : native.liveRequest === "confirmed"
                ? "not_needed"
                : "withheld",
          continuation: null,
        } satisfies LiveCodexServiceTierResult;
      const queue = orchestrator?.queueLiveTierContinuation;
      const continuation =
        queue === undefined
          ? null
          : yield* queue(
              {
                type: "message.dispatch",
                commandId,
                threadId,
                messageId,
                text: "Continue your work",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                ...(scope.thread === undefined ? {} : { senderThreadId: scope.thread.threadId }),
                modelSelection: native.selection,
                dispatchMode: { type: "queue_after_active" },
                explicitQueue: true,
                queuedToolBoundaryEligible: false,
              },
              runId,
              readTarget().pipe(
                Effect.map(
                  (target) =>
                    target !== null &&
                    !target.thread.threadMessagesBlocked &&
                    target.thread.snoozedUntil == null &&
                    target.runs.every(
                      (run) =>
                        run.id === runId ||
                        !["queued", "preparing", "starting", "running", "waiting"].includes(
                          run.status,
                        ),
                    ),
                ),
                Effect.orElseSucceed(() => false),
              ),
            ).pipe(
              Effect.map((result) =>
                result === null ? null : { sequence: result.sequence, messageId },
              ),
              Effect.orElseSucceed(() => "unconfirmed" as const),
            );
      return {
        ...base,
        liveRequest: "unsupported",
        providerObservedTier: null,
        rollover:
          continuation === null
            ? "refused"
            : continuation === "unconfirmed"
              ? "unconfirmed"
              : "queued",
        continuation: continuation === "unconfirmed" ? null : continuation,
      } satisfies LiveCodexServiceTierResult;
    },
    Effect.mapError((error) =>
      isConfigurationError(error)
        ? error
        : new ThreadSelfConfigurationError({ reason: "state_unavailable" }),
    ),
  );
  return ThreadSelfConfiguration.of({ read, save, applyLiveServiceTier });
});
export const layer = Layer.effect(ThreadSelfConfiguration, make).pipe(
  Layer.provide(NodeCrypto.layer),
);
