import * as Outbox from "./EffectOutbox.ts";
import * as Receipts from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as StartRefusals from "../jones/startRefusal/Store.ts";
import {
  makeUnreleasedStartProof,
  makeUnsentStartProof,
} from "../jones/provider/UnsentStartProof.ts";
import {
  executionProjection,
  executionWorkspace,
} from "../jones/threadConfiguration/executionSelection.ts";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  interruptedPendingProviderThread,
  preparingPendingProviderThread,
  type ProviderSwitchBeforeStartEvidence,
} from "../jones/providerSwitchBeforeStart/providerSwitchBeforeStart.ts";

import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  decideProviderSessionTransition,
  type ProviderSessionTransition,
} from "./ProviderSessionTransitionPolicy.ts";

export interface ProviderSwitchPlanV2 {
  readonly instanceChanged: boolean;
  readonly modelChanged: boolean;
  readonly targetProviderThreadId: ProviderThreadId | null;
  readonly releaseProviderSessionIds: ReadonlyArray<ProviderSessionId>;
  readonly transition: ProviderSessionTransition;
  readonly rebindPendingProviderThread?: OrchestrationV2ProviderThread;
}

export class ProviderSwitchPlanError extends Schema.TaggedError<ProviderSwitchPlanError>()(
  "ProviderSwitchPlanError",
  {
    threadId: ThreadId,
    targetProviderInstanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProviderSwitchServiceV2Shape {
  readonly plan: (input: {
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "providerSessions" | "providerThreads"
    > &
      Partial<Pick<OrchestrationV2ThreadProjection, "runs">>;
    readonly targetModelSelection: ModelSelection;
    readonly beforeStartEvidence?: ProviderSwitchBeforeStartEvidence;
    readonly rebindPreparing?: true;
  }) => Effect.Effect<ProviderSwitchPlanV2, ProviderSwitchPlanError>;
}

export class ProviderSwitchServiceV2 extends Context.Service<
  ProviderSwitchServiceV2,
  ProviderSwitchServiceV2Shape
>()("t3/orchestration-v2/ProviderSwitchService/ProviderSwitchServiceV2") {}

const isLiveProviderSession = (
  session: OrchestrationV2ThreadProjection["providerSessions"][number],
) => session.status !== "stopped" && session.status !== "error";

export const layer: Layer.Layer<
  ProviderSwitchServiceV2,
  never,
  ProviderAdapterRegistry.ProviderAdapterRegistryV2
> = Layer.effect(
  ProviderSwitchServiceV2,
  Effect.gen(function* () {
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const outbox = yield* Effect.serviceOption(Outbox.EffectOutboxV2);
    const receipts = yield* Effect.serviceOption(Receipts.CommandReceiptStoreV2);
    const sink = yield* Effect.serviceOption(EventSink.EventSinkV2);
    const refusals = yield* Effect.serviceOption(StartRefusals.StartRefusals);
    return ProviderSwitchServiceV2.of({
      plan: Effect.fn("ProviderSwitchService.plan")(
        function* ({ projection, targetModelSelection, beforeStartEvidence, rebindPreparing }) {
          projection = executionProjection(projection);
          const current = projection.thread.modelSelection;
          const instanceChanged = current.instanceId !== targetModelSelection.instanceId;
          const modelChanged = current.model !== targetModelSelection.model;
          const getMetadata = (instanceId: typeof current.instanceId) =>
            adapters.getMetadata !== undefined
              ? adapters.getMetadata(instanceId)
              : adapters.get(instanceId).pipe(
                  Effect.flatMap((adapter) =>
                    adapter.getCapabilities().pipe(
                      Effect.map((capabilities) => ({
                        driver: adapter.driver,
                        continuationKey: `${adapter.driver}:instance:${instanceId}`,
                        enabled: true,
                        capabilities,
                      })),
                    ),
                  ),
                );
          const currentInstance = yield* Effect.option(getMetadata(current.instanceId));
          const targetInstance = yield* Effect.option(getMetadata(targetModelSelection.instanceId));
          const targetAdapter = yield* Effect.option(adapters.get(targetModelSelection.instanceId));
          const currentSessions = projection.providerSessions
            .filter((session) => session.providerInstanceId === current.instanceId)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            );
          const boundProviderThread = projection.providerThreads.find(
            (thread) =>
              thread.id === projection.thread.activeProviderThreadId &&
              thread.providerInstanceId === current.instanceId,
          );
          const boundSession = currentSessions.find(
            (session) => session.id === boundProviderThread?.providerSessionId,
          );
          const currentSession =
            boundProviderThread === undefined
              ? currentSessions.find(isLiveProviderSession)
              : boundSession !== undefined && isLiveProviderSession(boundSession)
                ? boundSession
                : undefined;
          const negotiatedCapabilities =
            currentSession?.capabilities ??
            boundSession?.capabilities ??
            (boundProviderThread === undefined ? currentSessions[0]?.capabilities : undefined);
          const currentProviderThread =
            boundProviderThread?.nativeThreadRef != null ? boundProviderThread : undefined;
          const currentDriver = Option.isSome(currentInstance)
            ? currentInstance.value.driver
            : (projection.providerThreads.find(
                (thread) =>
                  thread.appThreadId === projection.thread.id &&
                  thread.ownerNodeId === null &&
                  thread.providerInstanceId === current.instanceId,
              )?.driver ?? currentSessions[0]?.driver);
          const certifiedUnsent = new Set<string>();
          if (
            beforeStartEvidence !== undefined &&
            Option.isSome(outbox) &&
            Option.isSome(receipts) &&
            Option.isSome(sink) &&
            Option.isSome(refusals)
          ) {
            const proveUnsent = makeUnsentStartProof({
              outbox: outbox.value,
              receipts: receipts.value,
              sink: sink.value,
              refusals: refusals.value,
            });
            const readBirth = sink.value.readUnreleasedStartBirth;
            const proveUnreleased =
              rebindPreparing === true &&
              beforeStartEvidence.runs.some((run) => run.status === "preparing") &&
              readBirth !== undefined
                ? makeUnreleasedStartProof({
                    outbox: outbox.value,
                    refusals: refusals.value,
                    readBirth,
                  })
                : undefined;
            for (const run of beforeStartEvidence.runs) {
              if (run.activeAttemptId === null) continue;
              const proved =
                run.status === "preparing" || run.status === "queued"
                  ? proveUnreleased !== undefined &&
                    (yield* proveUnreleased(run, beforeStartEvidence.attempts))
                  : yield* proveUnsent(run, beforeStartEvidence.attempts);
              if (proved) certifiedUnsent.add(run.activeAttemptId);
            }
          }
          const rebindPendingProviderThread =
            instanceChanged &&
            Option.isSome(currentInstance) &&
            Option.isSome(targetInstance) &&
            currentInstance.value.driver === targetInstance.value.driver &&
            targetInstance.value.enabled
              ? ((currentInstance.value.driver === "codex"
                  ? interruptedPendingProviderThread(
                      projection,
                      beforeStartEvidence,
                      certifiedUnsent,
                    )
                  : undefined) ??
                (rebindPreparing === true &&
                beforeStartEvidence?.providerThreads[0]?.driver === targetInstance.value.driver
                  ? preparingPendingProviderThread(projection, beforeStartEvidence, certifiedUnsent)
                  : undefined))
              : undefined;
          const hasCurrentHistory =
            currentSessions.length > 0 ||
            projection.providerThreads.some(
              (thread) =>
                thread.appThreadId === projection.thread.id &&
                thread.ownerNodeId === null &&
                thread.providerInstanceId === current.instanceId,
            );
          if (
            instanceChanged &&
            hasCurrentHistory &&
            rebindPendingProviderThread === undefined &&
            currentDriver === "codex" &&
            Option.isSome(targetInstance) &&
            targetInstance.value.driver === "codex" &&
            targetInstance.value.enabled
          ) {
            // A saved Codex conversation must survive an account switch;
            // handoff would create another one.
            if (
              Option.isNone(currentInstance) ||
              currentInstance.value.continuationKey.trim().length === 0 ||
              currentInstance.value.continuationKey !== targetInstance.value.continuationKey
            ) {
              return yield* new ProviderSwitchPlanError({
                threadId: projection.thread.id,
                targetProviderInstanceId: targetModelSelection.instanceId,
                cause:
                  "Cannot switch Codex accounts because the saved conversation is not compatible with the target account. Check that both accounts share the Codex sessions directory.",
              });
            }
            const nativeRef = currentProviderThread?.nativeThreadRef;
            if (
              currentProviderThread?.appThreadId !== projection.thread.id ||
              currentProviderThread.ownerNodeId !== null ||
              currentProviderThread.driver !== "codex" ||
              nativeRef?.driver !== "codex" ||
              nativeRef.nativeId === null ||
              nativeRef.nativeId.trim().length === 0
            ) {
              return yield* new ProviderSwitchPlanError({
                threadId: projection.thread.id,
                targetProviderInstanceId: targetModelSelection.instanceId,
                cause:
                  "Cannot switch Codex accounts without a valid saved conversation. Check that both accounts share the Codex sessions directory.",
              });
            }
          }
          const selectionTransition =
            current.instanceId === targetModelSelection.instanceId &&
            !modelSelectionsEqual(current, targetModelSelection) &&
            Option.isSome(targetAdapter) &&
            Option.isSome(currentInstance) &&
            (currentSession !== undefined || currentProviderThread !== undefined)
              ? negotiatedCapabilities === undefined &&
                modelSelectionsEqual(
                  { ...current, model: targetModelSelection.model },
                  targetModelSelection,
                )
                ? // A detached session can apply a model-only change when it opens.
                  ({ type: "apply_on_next_turn" } as const)
                : yield* targetAdapter.value.planSelectionTransition({
                    current,
                    target: targetModelSelection,
                    sessionCapabilities:
                      negotiatedCapabilities ?? currentInstance.value.capabilities,
                  })
              : undefined;
          // A selection change keeps the thread where it is. A shared session's cwd is the
          // workspace of whichever thread opened it, not a move of this thread.
          const workspace =
            projection.thread.worktreePath ?? currentSession?.cwd ?? "<unresolved-workspace>";
          const transition =
            Option.isNone(targetInstance) || Option.isNone(targetAdapter)
              ? ({
                  type: "reject",
                  reason: "The target provider instance is unavailable.",
                } as const)
              : decideProviderSessionTransition({
                  current:
                    Option.isNone(currentInstance) ||
                    (currentSession === undefined && currentProviderThread === undefined)
                      ? null
                      : {
                          driver: currentInstance.value.driver,
                          continuationIdentity: {
                            driverKind: currentInstance.value.driver,
                            continuationKey: currentInstance.value.continuationKey,
                          },
                          modelSelection: current,
                          runtimeMode: projection.thread.runtimeMode,
                          interactionMode: projection.thread.interactionMode,
                          workspace: executionWorkspace(
                            projection.thread.worktreePath,
                            currentSession,
                          ),
                        },
                  target: {
                    driver: targetInstance.value.driver,
                    continuationIdentity: {
                      driverKind: targetInstance.value.driver,
                      continuationKey: targetInstance.value.continuationKey,
                    },
                    modelSelection: targetModelSelection,
                    runtimeMode: projection.thread.runtimeMode,
                    interactionMode: projection.thread.interactionMode,
                    workspace,
                    available: targetInstance.value.enabled,
                  },
                  ...(selectionTransition === undefined ? {} : { selectionTransition }),
                });
          if (transition.type === "reject") {
            return yield* new ProviderSwitchPlanError({
              threadId: projection.thread.id,
              targetProviderInstanceId: targetModelSelection.instanceId,
              cause: transition.reason,
            });
          }
          const targetProviderThread = projection.providerThreads
            .filter(
              (thread) =>
                thread.appThreadId === projection.thread.id &&
                thread.ownerNodeId === null &&
                thread.providerInstanceId === targetModelSelection.instanceId,
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            )[0];
          const releaseProviderSessionIds = projection.providerSessions
            .filter((session) => {
              if (!isLiveProviderSession(session)) return false;
              if (transition.type === "restart_and_resume") {
                // Release only the replaced session; peers can serve pooled or delegated bindings.
                return session.id === currentSession?.id;
              }
              if (transition.type === "create_with_handoff") {
                return session.providerInstanceId !== targetModelSelection.instanceId;
              }
              return false;
            })
            .map((session) => session.id);
          return {
            instanceChanged,
            modelChanged,
            targetProviderThreadId: targetProviderThread?.id ?? null,
            releaseProviderSessionIds,
            transition,
            ...(rebindPendingProviderThread === undefined ? {} : { rebindPendingProviderThread }),
          };
        },
        (effect, { projection, targetModelSelection }) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSwitchPlanError({
                  threadId: projection.thread.id,
                  targetProviderInstanceId: targetModelSelection.instanceId,
                  cause,
                }),
            ),
          ),
      ),
    });
  }),
);
