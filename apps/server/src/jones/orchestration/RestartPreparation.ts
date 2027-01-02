import { Quiescence } from "@t3tools/shared/Quiescence";
import { EventId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import {
  OrchestrationV2ProviderRef,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { runtimeBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  CapturedRuntimeStop,
  CapturedRuntimeRetirement,
  ProviderAdapterError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type { ProviderTurnControlError } from "../../orchestration-v2/ProviderTurnControlService.ts";
import type {
  ProviderTurnStartError,
  ProviderTurnStartRunStateMissingError,
} from "../../orchestration-v2/ProviderTurnStartService.ts";
import type { ProviderSessionManagerV2Error } from "../../orchestration-v2/ProviderSessionManager.ts";
import { CurrentRestartInterrupt } from "../provider/StartAdmission.ts";
import {
  HELD_SOURCE_STOP_DELAY,
  type ExclusiveSource,
} from "../providerRetirement/exclusiveSource.ts";
import { findTransferRefusal } from "../providerRetirement/transferPreflight.ts";
import { CurrentTransferSource } from "../providerRetirement/transferSource.ts";
import { findSteerFailure } from "./LateSteer.ts";

type RestartStartError = ProviderTurnStartError | ProviderTurnStartRunStateMissingError;

export const RESTART_TERMINAL_TIMEOUT_MS = 30_000;

export class RestartPreparationError extends Schema.TaggedError<RestartPreparationError>()(
  "RestartPreparationError",
  {
    threadId: ThreadId,
    stage: Schema.Literals(["interrupt", "terminal", "detach", "admission"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Provider restart preparation failed during ${this.stage}; the restart will not be replayed.`;
  }
}

export class RestartThreadHeld extends Schema.TaggedError<RestartThreadHeld>()(
  "RestartThreadHeld",
  { threadId: ThreadId, stage: Schema.Literals(["interrupt", "detach"]) },
) {
  override get message() {
    return this.stage === "interrupt"
      ? "The previous provider turn has an unresolved restart interrupt. Wait for its terminal evidence or stop that exact runtime before starting more work."
      : "The previous provider runtime has an unresolved restart retirement. Wait for its exact retirement or stop that runtime before starting more work.";
  }
}
const isRestartPreparationError = Schema.is(RestartPreparationError);
const isRestartThreadHeld = Schema.is(RestartThreadHeld);
const sameBinding = Schema.toEquivalence(ProviderRuntimeBinding);
const sameNativeRef = Schema.toEquivalence(OrchestrationV2ProviderRef);

export function findRestartPreparationFailure(
  value: unknown,
): RestartPreparationError | RestartThreadHeld | undefined {
  const pending = [value];
  const seen = new Set<unknown>();
  for (let remaining = 64; pending.length > 0 && remaining > 0; remaining -= 1) {
    const current = pending.pop();
    if (isRestartPreparationError(current) || isRestartThreadHeld(current)) return current;
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    if (Cause.isCause(current)) {
      for (const reason of current.reasons) {
        if (reason._tag === "Fail") pending.push(reason.error);
        if (reason._tag === "Die") pending.push(reason.defect);
      }
    }
    if ("cause" in current) pending.push(current.cause);
  }
}

type RestartEffect = EffectOutbox.OrchestrationEffectV2 & {
  readonly request: Extract<
    EffectOutbox.OrchestrationEffectV2["request"],
    { type: "provider-turn.restart" }
  >;
};
type OldTarget = Pick<RestartEffect, "threadId"> &
  Pick<RestartEffect["request"], "providerThreadId" | "providerTurnId" | "interruptedAttemptId">;
export type RestartPreparationWriteError =
  | ProjectionStore.ProjectionStoreV2Error
  | EventSink.EventSinkV2Error;

export const awaitRestartTerminal = Effect.fn("RestartPreparation.awaitRestartTerminal")(
  function* (input: {
    readonly target: OldTarget;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly sink: EventSink.EventSinkV2["Service"];
  }) {
    const { target, projections, sink } = input;
    const read = projections
      .getProviderControlContext(target.threadId, {
        providerThreadId: target.providerThreadId,
        providerTurnId: target.providerTurnId,
        attemptId: target.interruptedAttemptId,
      })
      .pipe(
        Effect.map(
          ({ providerTurn, attempt }) =>
            providerTurn?.id === target.providerTurnId &&
            providerTurn.runAttemptId === target.interruptedAttemptId &&
            providerTurn.status !== "running" &&
            attempt?.id === target.interruptedAttemptId &&
            attempt.status !== "running",
        ),
      );
    // The cursor precedes the first read; EventSink subscribes before replaying it.
    // The second read also covers a terminal committed while observation starts.
    const afterSequence = yield* sink.latestSequence({ threadId: target.threadId });
    if (yield* read) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const observation = yield* sink
          .stream({ threadId: target.threadId, afterSequence, eventType: "provider-turn.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.id === target.providerTurnId,
            ),
            Stream.mapEffect(() => read),
            Stream.filter(Boolean),
            Stream.runHead,
            Effect.flatMap((terminal) => (Option.isSome(terminal) ? Effect.void : Effect.never)),
            Effect.forkScoped,
          );
        if (yield* read) return;
        // Parked on the provider's terminal, as upstream's restart wait records it.
        yield* (yield* Quiescence).waiting(Fiber.join(observation));
      }),
    );
  },
  (effect, input) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(RESTART_TERMINAL_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(
            new RestartPreparationError({
              threadId: input.target.threadId,
              stage: "terminal",
              cause: "The captured old provider turn has no persisted terminal evidence.",
            }),
          ),
      }),
    ),
);

export class RestartPreparation extends Context.Service<
  RestartPreparation,
  {
    readonly run: (input: {
      readonly effect: RestartEffect;
      readonly interrupt: Effect.Effect<void, ProviderTurnControlError | RestartPreparationError>;
      readonly detach: Effect.Effect<void, ProviderSessionManagerV2Error | RestartPreparationError>;
      readonly start: Effect.Effect<void, RestartStartError>;
      readonly captureStop?: (
        providerThread: OrchestrationV2ProviderThread,
      ) => Effect.Effect<
        CapturedRuntimeStop | null,
        ProviderAdapterError | ProviderSessionManagerV2Error
      >;
      readonly captureRetirement?: (
        binding: ProviderRuntimeBinding,
      ) => Effect.Effect<CapturedRuntimeRetirement | null, ProviderSessionManagerV2Error>;
      readonly captureSource?: Effect.Effect<ExclusiveSource | null>;
    }) => Effect.Effect<
      void,
      | RestartPreparationError
      | RestartThreadHeld
      | RestartStartError
      | ProjectionStore.ProjectionStoreV2Error
      | EventStore.EventStoreV2Error
    >;
    readonly assertThreadOpen: (
      threadId: ThreadId,
    ) => Effect.Effect<void, RestartThreadHeld | ProjectionStore.ProjectionStoreV2Error>;
    readonly captureHeldRuntimeStop: (
      threadId: ThreadId,
    ) => Effect.Effect<CapturedRuntimeStop | null>;
    readonly resolveAfterTeardown: (binding: ProviderRuntimeBinding) => Effect.Effect<void>;
    /**
     * Calls `listener` with the thread ID each time one of its holds is released, until the scope
     * closes. A hold is released only on proof about its exact old runtime or turn, never on a
     * timeout. The thread can hold others, so check `assertThreadOpen` before starting work.
     * Listeners run synchronously inside the release: keep them short, and fork any real work.
     */
    readonly subscribeHoldReleased: (
      listener: (threadId: ThreadId) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly recordSteerFailure: (
      effect: EffectOutbox.OrchestrationEffectV2,
      cause: unknown,
    ) => Effect.Effect<void, RestartPreparationWriteError>;
  }
>()("t3/jones/orchestration/RestartPreparation") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const events = yield* EventStore.EventStoreV2;
  const scope = yield* Effect.scope;
  interface Hold {
    readonly target: OldTarget;
    readonly binding: ProviderRuntimeBinding | undefined;
    readonly capture: CapturedRuntimeStop | null;
    readonly source: ExclusiveSource | null;
    retirement: CapturedRuntimeRetirement | null;
    retirementRefused: boolean;
    readonly readRetirement: Effect.Effect<CapturedRuntimeRetirement | null>;
    readonly stage: "interrupt" | "detach";
  }
  const holds = new Map<string, Hold>();
  const releaseListeners = new Set<(threadId: ThreadId) => void>();
  const release = (id: string) => {
    const hold = holds.get(id);
    if (hold === undefined) return;
    holds.delete(id);
    for (const listener of Array.from(releaseListeners)) {
      try {
        listener(hold.target.threadId);
      } catch {
        // The hold is already released; one listener cannot keep the others from hearing it.
      }
    }
  };
  // One observer per hold, kept after detach returns; missing manager state is never retirement proof.
  const observeRetirement = (id: string, retirement: CapturedRuntimeRetirement) => {
    const hold = holds.get(id);
    return Effect.gen(function* () {
      const observation = yield* retirement.awaitRetired.pipe(Effect.forkChild);
      const result = yield* Fiber.await(observation);
      return Exit.isFailure(result) ? yield* Effect.fail(result.cause) : result.value;
    }).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- legacy Jones retry is bounded by its caller's lifetime
      Effect.retry({
        schedule: Schedule.spaced("1 second"),
        while: (cause) => findTransferRefusal(cause) === undefined,
      }),
      Effect.tapError((cause) =>
        Effect.sync(() => {
          if (
            hold !== undefined &&
            holds.get(id) === hold &&
            hold.retirement === retirement &&
            findTransferRefusal(cause) !== undefined
          )
            hold.retirementRefused = true;
        }),
      ),
      Effect.tap((receipt) =>
        Effect.sync(() => {
          if (
            hold?.binding !== undefined &&
            holds.get(id) === hold &&
            sameBinding(hold.binding, receipt.binding)
          )
            release(id);
        }),
      ),
      Effect.ignoreCause,
      Effect.forkIn(scope, { uninterruptible: false, startImmediately: true }),
    );
  };
  // The proof can arrive after the interrupt or detach gave up: a recorded stop, a late
  // retirement, or the source's own session ending. Once a retirement exists, only its receipt
  // counts.
  const recheckRuntime = Effect.fn("RestartPreparation.recheckRuntime")(function* (
    id: string,
    hold: Hold,
    binding: ProviderRuntimeBinding,
  ) {
    if (yield* sink.hasStoppedRuntime(binding).pipe(Effect.orElseSucceed(() => false)))
      return release(id);
    if (hold.retirement !== null && !hold.retirementRefused) return;
    const previous = hold.retirement;
    const retirement = yield* hold.readRetirement;
    if (hold.retirement !== previous || (hold.retirement !== null && !hold.retirementRefused))
      return;
    if (retirement !== null && retirement !== previous) {
      hold.retirement = retirement;
      hold.retirementRefused = false;
      yield* observeRetirement(id, retirement);
    } else if (hold.source !== null && (yield* hold.source.exited(binding))) release(id);
  });
  /**
   * A detach that failed before it began leaves the agent the user switched away from running.
   * Repeat that exact detach once: closing an exclusive session ends its agent and yields the
   * receipt the hold waits for. It touches no queued message, and a failure keeps the hold.
   */
  const stopHeldSource = Effect.fn("RestartPreparation.stopHeldSource")(function* (
    id: string,
    hold: Hold,
    binding: ProviderRuntimeBinding,
    source: ExclusiveSource,
    detach: Effect.Effect<void, ProviderSessionManagerV2Error | RestartPreparationError>,
  ) {
    yield* Effect.sleep(HELD_SOURCE_STOP_DELAY);
    if (holds.get(id) !== hold) return;
    yield* recheckRuntime(id, hold, binding);
    if (holds.get(id) !== hold || hold.retirement !== null) return;
    const { thread } = yield* projections.getThreadRecords(hold.target.threadId, []);
    if (thread.archivedAt !== null || thread.deletedAt !== null) return;
    if (!(yield* source.isLive)) return;
    yield* detach.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A held provider switch could not stop its previous agent", { cause }),
      ),
    );
    yield* recheckRuntime(id, hold, binding);
  });
  const assertThreadOpen = Effect.fn("RestartPreparation.assertThreadOpen")(function* (
    threadId: ThreadId,
  ) {
    for (const [id, hold] of holds) {
      if (hold.target.threadId !== threadId) continue;
      if (hold.stage === "interrupt") {
        const current = yield* projections.getProviderControlContext(threadId, {
          providerThreadId: hold.target.providerThreadId,
          providerTurnId: hold.target.providerTurnId,
          attemptId: hold.target.interruptedAttemptId,
        });
        if (
          current.providerTurn?.id === hold.target.providerTurnId &&
          current.providerTurn.runAttemptId === hold.target.interruptedAttemptId &&
          current.providerTurn.status !== "running"
        ) {
          release(id);
          continue;
        }
      }
      // An agent that ended without settling its turn leaves that row running forever.
      if (hold.binding !== undefined) {
        yield* recheckRuntime(id, hold, hold.binding);
        if (!holds.has(id)) continue;
      }
      return yield* new RestartThreadHeld({ threadId, stage: hold.stage });
    }
  });
  return RestartPreparation.of({
    assertThreadOpen,
    captureHeldRuntimeStop: Effect.fn("RestartPreparation.captureHeldRuntimeStop")(function* (
      threadId: ThreadId,
    ) {
      const targets = Array.from(holds.values()).filter(
        (hold) => hold.target.threadId === threadId,
      );
      const capture = targets.length === 1 ? targets[0]!.capture : null;
      if (capture === null) return null;
      if (capture.retirement !== undefined && (yield* capture.retirement.started)) return capture;
      return (yield* capture.isCurrent) ? capture : null;
    }),
    resolveAfterTeardown: Effect.fn("RestartPreparation.resolveAfterTeardown")((binding) =>
      Effect.sync(() => {
        for (const [id, hold] of holds) {
          if (
            hold.binding !== undefined &&
            Object.entries(hold.binding).every(
              ([key, value]) => binding[key as keyof ProviderRuntimeBinding] === value,
            )
          )
            release(id);
        }
      }),
    ),
    subscribeHoldReleased: Effect.fn("RestartPreparation.subscribeHoldReleased")(
      (listener: (threadId: ThreadId) => void) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            releaseListeners.add(listener);
          }),
          () =>
            Effect.sync(() => {
              releaseListeners.delete(listener);
            }),
        ),
    ),
    run: Effect.fn("RestartPreparation.run")(function* ({
      effect,
      interrupt,
      detach,
      start,
      captureStop,
      captureRetirement,
      captureSource,
    }: Parameters<RestartPreparation["Service"]["run"]>[0]) {
      const { request, threadId } = effect;
      const committed = yield* events
        .readByCommandId({ commandId: effect.commandId })
        .pipe(Stream.runCollect);
      const runEvent = committed.find(
        ({ event }) => event.type === "run.updated" && event.payload.id === request.runId,
      )?.event;
      const attemptEvent = committed.find(
        ({ event }) =>
          event.type === "run-attempt.created" && event.payload.runId === request.runId,
      )?.event;
      const nodeEvent = committed.find(
        ({ event }) =>
          runEvent?.type === "run.updated" &&
          event.type === "node.updated" &&
          event.payload.runId === request.runId &&
          event.payload.id === runEvent.payload.rootNodeId &&
          event.payload.parentNodeId === null,
      )?.event;
      if (
        runEvent?.type !== "run.updated" ||
        attemptEvent?.type !== "run-attempt.created" ||
        nodeEvent?.type !== "node.updated" ||
        runEvent.threadId !== threadId ||
        runEvent.payload.activeAttemptId !== attemptEvent.payload.id ||
        attemptEvent.payload.id === request.interruptedAttemptId ||
        runEvent.payload.rootNodeId !== nodeEvent.payload.id ||
        attemptEvent.payload.rootNodeId !== nodeEvent.payload.id
      ) {
        return yield* new RestartPreparationError({
          threadId,
          stage: "admission",
          cause: "The recorded restart successor is unavailable.",
        });
      }
      const run = runEvent.payload;
      const attempt = attemptEvent.payload;
      const node = nodeEvent.payload;
      const current = yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      });
      if (
        !current.runs.some(
          (row) =>
            row.id === run.id && row.status === "starting" && row.activeAttemptId === attempt.id,
        )
      )
        return;
      const old = yield* projections.getProviderControlContext(threadId, {
        providerThreadId: request.providerThreadId,
        providerTurnId: request.providerTurnId,
        attemptId: request.interruptedAttemptId,
      });
      const replacement = request.sessionTransition;
      const separateAccount =
        replacement?.type === "replace" && run.providerThreadId !== request.providerThreadId;
      const destination = separateAccount
        ? committed.find(
            ({ event }) =>
              event.type === "provider-thread.updated" && event.payload.id === run.providerThreadId,
          )?.event
        : undefined;
      const oldThread =
        old.providerThread !== undefined && old.attempt !== undefined
          ? {
              ...old.providerThread,
              providerSessionId: request.providerSessionId,
              providerInstanceId: old.attempt.providerInstanceId,
            }
          : undefined;
      if (
        separateAccount &&
        (destination?.type !== "provider-thread.updated" ||
          old.providerThread === undefined ||
          old.attempt?.providerThreadId !== request.providerThreadId ||
          old.attempt.runId !== request.runId ||
          old.providerThread.providerSessionId !== request.providerSessionId ||
          old.providerThread.providerInstanceId !== old.attempt.providerInstanceId ||
          destination.threadId !== threadId ||
          destination.payload.appThreadId !== threadId ||
          destination.payload.id !== attempt.providerThreadId ||
          destination.payload.id !== node.providerThreadId ||
          destination.payload.driver !== old.providerThread.driver ||
          destination.payload.providerSessionId !== replacement.replacementProviderSessionId ||
          destination.payload.providerInstanceId !== run.providerInstanceId ||
          destination.payload.providerInstanceId === old.providerThread.providerInstanceId ||
          destination.payload.runtimeIdentity !== undefined ||
          destination.payload.nativeThreadRef === null ||
          old.providerThread.nativeThreadRef === null ||
          !sameNativeRef(destination.payload.nativeThreadRef, old.providerThread.nativeThreadRef))
      )
        return yield* new RestartPreparationError({
          threadId,
          stage: "admission",
          cause: "The recorded account restart does not match its source and destination.",
        });
      const generation = oldThread?.runtimeIdentity?.runtimeGeneration;
      const binding =
        oldThread === undefined
          ? undefined
          : generation !== undefined
            ? runtimeBinding(oldThread, generation)
            : separateAccount
              ? ((yield* sink
                  .readStoppedRuntime(oldThread)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new RestartPreparationError({ threadId, stage: "admission", cause }),
                    ),
                  )) ?? undefined)
              : undefined;
      const candidate =
        captureStop !== undefined && oldThread !== undefined
          ? yield* captureStop(oldThread).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(
                      Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
                    )
                  : Effect.succeed(null),
              ),
            )
          : null;
      const capture =
        candidate !== null && binding !== undefined && sameBinding(binding, candidate.binding)
          ? candidate
          : null;
      const readRetirement =
        captureRetirement === undefined || binding === undefined
          ? Effect.succeed(null)
          : captureRetirement(binding).pipe(
              Effect.map((retirement) =>
                retirement !== null && sameBinding(binding, retirement.binding) ? retirement : null,
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(
                      Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)),
                    )
                  : Effect.succeed(null),
              ),
            );
      const source = captureSource === undefined ? null : yield* captureSource;
      const detachSource = detach.pipe(
        Effect.provideService(CurrentTransferSource, binding === undefined ? undefined : [binding]),
      );
      let retirement: CapturedRuntimeRetirement | null = null;
      let stage: "interrupt" | "detach" | "admission" = "admission";
      const preparation = Effect.gen(function* () {
        yield* assertThreadOpen(threadId);
        stage = "interrupt";
        yield* interrupt.pipe(
          Effect.provideService(
            CurrentRestartInterrupt,
            replacement?.type === "replace" && !separateAccount && binding !== undefined
              ? {
                  binding,
                  providerTurnId: request.providerTurnId,
                  replacementProviderSessionId: replacement.replacementProviderSessionId,
                }
              : undefined,
          ),
        );
        stage = "detach";
        retirement = yield* readRetirement;
        yield* detachSource.pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause) || findTransferRefusal(cause) !== undefined)
                return yield* Effect.failCause(cause);
              retirement ??= yield* readRetirement;
              if (retirement === null || binding === undefined)
                return yield* Effect.failCause(cause);
              // Detach's short caller deadline does not cancel its captured worker.
              // Await that worker's proof once; never dispatch retirement again.
              const receipt = yield* (yield* Quiescence).waiting(
                retirement.awaitRetired.pipe(
                  Effect.timeout("2 minutes"),
                  Effect.catchCause((observationCause) =>
                    Effect.failCause(
                      Cause.hasInterruptsOnly(observationCause)
                        ? Cause.fromReasons<never>(
                            observationCause.reasons.filter(Cause.isInterruptReason),
                          )
                        : findTransferRefusal(observationCause) !== undefined
                          ? Cause.fail(
                              new RestartPreparationError({
                                threadId,
                                stage: "detach",
                                cause: observationCause,
                              }),
                            )
                          : cause,
                    ),
                  ),
                ),
              );
              if (!sameBinding(binding, receipt.binding)) return yield* Effect.failCause(cause);
            }),
          ),
        );
        if (destination?.type === "provider-thread.updated" && oldThread !== undefined) {
          retirement ??= yield* readRetirement;
          const receipt =
            retirement === null
              ? null
              : yield* retirement.awaitRetired.pipe(Effect.timeout("2 minutes"));
          if (
            binding === undefined ||
            (receipt === null
              ? !(yield* sink.hasStoppedRuntime(binding))
              : !sameBinding(binding, receipt.binding))
          )
            return yield* new RestartPreparationError({
              threadId,
              stage: "detach",
              cause: "The original account writer has no exact retirement proof.",
            });

          stage = "admission";
          const recorded = destination.payload;
          const fresh = yield* projections.getThreadRecords(
            threadId,
            ["runs", "providerThreads", "providerSessions"],
            { runIds: [run.id] },
          );
          const currentRun = fresh.runs.find((row) => row.id === run.id);
          if (currentRun?.activeAttemptId !== attempt.id || currentRun.status !== "starting")
            return false;
          const current = fresh.providerThreads.find((row) => row.id === recorded.id);
          const activeId = fresh.thread.activeProviderThreadId;
          if (
            currentRun.providerThreadId !== recorded.id ||
            currentRun.providerInstanceId !== recorded.providerInstanceId ||
            current === undefined ||
            current.appThreadId !== recorded.appThreadId ||
            current.driver !== recorded.driver ||
            current.providerInstanceId !== recorded.providerInstanceId ||
            current.providerSessionId !== recorded.providerSessionId ||
            current.runtimeIdentity !== undefined ||
            current.nativeThreadRef === null ||
            recorded.nativeThreadRef === null ||
            !sameNativeRef(current.nativeThreadRef, recorded.nativeThreadRef) ||
            (activeId !== current.id && activeId !== oldThread.id)
          )
            return yield* new RestartPreparationError({
              threadId,
              stage: "admission",
              cause: "The recorded account restart no longer owns its destination.",
            });

          // An update from the interrupted writer may have briefly become the active row.
          // Its captured attachment is fenced now, so restore the current attempt's destination.
          const occurredAt = yield* DateTime.now;
          const successorEvents: Array<OrchestrationV2DomainEvent> = [];
          if (fresh.providerSessions.some((session) => session.id === request.providerSessionId))
            successorEvents.push({
              id: EventId.make(`${effect.id}:preparation:source-detached`),
              type: "provider-session.detached",
              threadId,
              runId: run.id,
              driver: oldThread.driver,
              providerInstanceId: oldThread.providerInstanceId,
              occurredAt,
              payload: {
                providerSessionId: request.providerSessionId,
                detachedAt: occurredAt,
                reason: "Account switch retired the previous writer.",
              },
            });
          if (activeId !== current.id)
            successorEvents.push({
              id: EventId.make(`${effect.id}:preparation:destination`),
              type: "provider-thread.updated",
              threadId,
              runId: run.id,
              driver: current.driver,
              providerInstanceId: current.providerInstanceId,
              occurredAt,
              payload: current,
            });
          if (successorEvents.length > 0) {
            const activation = yield* sink.writeIfRunCurrent({
              threadId,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              ...(activeId === current.id
                ? {}
                : {
                    runtimeIdentityBoundary: {
                      expectedGeneration: null,
                      expectedProviderThreadIdentity: current,
                    },
                  }),
              events: successorEvents,
            });
            if (!activation.committed)
              return yield* new RestartPreparationError({
                threadId,
                stage: "admission",
                cause: "The account restart changed before the destination could be activated.",
              });
          }
        }
        return true;
      });
      const result = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* Effect.exit(restore(preparation));
          if (Exit.isSuccess(result)) return result;
          // Hold before publishing failure: queued work may react to that commit.
          // A refused transfer detached nothing. Its source keeps the thread, and the session
          // manager opens no other session for the thread while it does.
          if (
            stage !== "admission" &&
            (stage === "interrupt" || findTransferRefusal(result.cause) === undefined)
          ) {
            if (stage === "detach" && retirement === null)
              retirement = yield* readRetirement.pipe(
                Effect.catchCause(() => Effect.succeed(null)),
              );
            const hold: Hold = {
              target: { threadId, ...request },
              binding,
              capture,
              source,
              retirement,
              retirementRefused: false,
              readRetirement: readRetirement.pipe(Effect.catchCause(() => Effect.succeed(null))),
              stage,
            };
            holds.set(effect.id, hold);
            if (stage === "detach" && retirement !== null)
              yield* observeRetirement(effect.id, retirement);
            else if (stage === "detach" && binding !== undefined && source !== null)
              yield* stopHeldSource(effect.id, hold, binding, source, detachSource).pipe(
                Effect.ignoreCause({ log: true }),
                Effect.forkIn(scope, { uninterruptible: false }),
              );
          }
          const reportedStage = findRestartPreparationFailure(result.cause)?.stage ?? stage;
          const terminalReason = sink.supersededTerminalTrace?.read({ threadId, ...request });
          const now = yield* DateTime.now;
          const eventBase = {
            threadId,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          };
          const refusedTransfer = findTransferRefusal(result.cause);
          const failure = {
            class: "provider_error" as const,
            message:
              refusedTransfer !== undefined && reportedStage === "detach"
                ? `${refusedTransfer.message} The replacement was not started.`
                : reportedStage === "terminal"
                  ? "Restart preparation failed during terminal. Durable terminal confirmation for the previous provider turn is unavailable. The replacement was not started."
                  : `Restart preparation failed during ${reportedStage}. The replacement was not started. Stop the previous runtime before trying again.`,
            code:
              reportedStage === "terminal"
                ? `restart_terminal_unpersisted_${terminalReason ?? "none_observed"}`
                : null,
            retryable: false,
          };
          const failureEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:item`),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make(`${effect.id}:preparation`),
                threadId,
                runId: run.id,
                nodeId: node.id,
                providerThreadId: attempt.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                type: "error",
                title: "Provider restart could not finish",
                failure,
                status: "failed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:run`),
              type: "run.updated",
              payload: { ...run, status: "failed", completedAt: now },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:attempt`),
              type: "run-attempt.updated",
              payload: { ...attempt, status: "failed", completedAt: now },
            },
            {
              ...eventBase,
              id: EventId.make(`${effect.id}:preparation:node`),
              type: "node.updated",
              payload: { ...node, status: "failed", completedAt: now },
            },
          ];
          yield* sink
            .writeIfRunCurrent({
              threadId,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              events: failureEvents,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.fail(new RestartPreparationError({ threadId, stage: reportedStage, cause })),
              ),
            );
          return result;
        }),
      );
      if (Exit.isFailure(result))
        return yield* new RestartPreparationError({
          threadId,
          stage: findRestartPreparationFailure(result.cause)?.stage ?? stage,
          cause: result.cause,
        });
      if (result.value) yield* start;
    }),
    recordSteerFailure: Effect.fn("RestartPreparation.recordSteerFailure")(function* (
      effect: EffectOutbox.OrchestrationEffectV2,
      cause: unknown,
    ) {
      if (
        effect.request.type !== "provider-turn.steer" &&
        effect.request.type !== "provider-turn.steer-batch"
      )
        return;
      const failure = findSteerFailure(cause);
      if (failure === undefined) return;
      const context = yield* projections.getProviderControlContext(effect.threadId, effect.request);
      if (context.run === undefined || context.providerTurn === undefined) return;
      const now = yield* DateTime.now;
      const id = TurnItemId.make(`${effect.id}:control-failure`);
      const existing = yield* projections.getTurnItem({ threadId: effect.threadId, itemId: id });
      if (existing !== null) return;
      const unknown = failure._tag === "SteerOutcomeUnknown";
      yield* sink.write({
        events: [
          {
            id: EventId.make(`${effect.id}:control-failure`),
            type: "turn-item.updated",
            threadId: effect.threadId,
            runId: context.run.id,
            nodeId: context.providerTurn.nodeId,
            occurredAt: now,
            payload: {
              id,
              threadId: effect.threadId,
              runId: context.run.id,
              nodeId: context.providerTurn.nodeId,
              providerThreadId: effect.request.providerThreadId,
              providerTurnId: effect.request.providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              type: "error",
              title: "Steering message not confirmed",
              failure: {
                class: "provider_error",
                message: unknown
                  ? "The provider did not acknowledge this steering message in time. Delivery is unknown; it will not be sent again. New work on this provider account is held until the request is reconciled or its runtime is stopped."
                  : "This steering message was not sent because provider control admission was unavailable. It will not be retried automatically.",
                code: null,
                retryable: false,
              },
              status: "failed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    }),
  });
});

export const layer = Layer.effect(RestartPreparation, make);
