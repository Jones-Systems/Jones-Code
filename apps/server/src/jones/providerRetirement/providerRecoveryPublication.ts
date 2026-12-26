import type { EventId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RequestedRuntimeIdentity,
  ObservedRuntimeIdentity,
  ProviderRuntimeBinding,
} from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderRuntimeBindingError,
  runtimeBinding,
  unobservedRuntimeIdentity,
  type CapturedRuntimeBindingPublication,
  type ProviderAdapterEvent,
  type ProviderAdapterError,
  type ProviderAdapterSessionRuntime,
  type RuntimeBindingPublicationInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Origin from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import type * as Sink from "../../orchestration-v2/EventSink.ts";
import type * as Store from "../../orchestration-v2/EventStore.ts";
import type * as Ingestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import type * as Physical from "../runtime/PhysicalRuntimeEvidence.ts";

export interface PublicationReservation {
  readonly previous: Map<string, string | null>;
  readonly bindings: Map<string, ThreadId>;
  readonly invalidated: Set<string>;
}

/**
 * The provider threads a launch for `threadId` can bind or replace, with their current generation.
 * A thread's records also reach its subagents' provider threads. Those belong to the child's app
 * thread, and EventSink refuses to bind a row across app threads, so a child closing its own
 * session must not look like a changed predecessor here.
 */
export const launchPredecessors = (
  rows: ReadonlyArray<OrchestrationV2ProviderThread>,
  launch: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderAdapterSessionRuntime["driver"];
  },
): Map<string, string | null> =>
  new Map(
    rows
      .filter(
        (row) =>
          row.appThreadId === launch.threadId &&
          row.providerInstanceId === launch.instanceId &&
          row.driver === launch.driver,
      )
      .map((row) => [String(row.id), row.runtimeIdentity?.runtimeGeneration ?? null]),
  );

const publicationKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);
const equivalentBinding = Schema.toEquivalence(ProviderRuntimeBinding);
const equivalentThread = Schema.toEquivalence(OrchestrationV2ProviderThread);
const equivalentRequested = Schema.toEquivalence(RequestedRuntimeIdentity);
const equivalentObserved = Schema.toEquivalence(ObservedRuntimeIdentity);
const sameRequested = (
  left: RequestedRuntimeIdentity | undefined,
  right: RequestedRuntimeIdentity,
) => left !== undefined && equivalentRequested(left, right);
const sameObserved = (left: ObservedRuntimeIdentity | undefined, right: ObservedRuntimeIdentity) =>
  left !== undefined && equivalentObserved(left, right);

export function makeProviderRecoveryPublication(ports: {
  readonly driver: ProviderAdapterSessionRuntime["driver"];
  readonly instanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly reservations: Map<string, PublicationReservation>;
  readonly allocate: (threadId: ThreadId) => Effect.Effect<EventId, ProviderAdapterError>;
  readonly readThread: (
    threadId: ThreadId,
    id: string,
  ) => Effect.Effect<OrchestrationV2ProviderThread | undefined, ProviderAdapterError>;
  readonly events: Pick<Store.EventStoreV2Shape, "read">;
  readonly sink: Pick<Sink.EventSinkV2Shape, "write">;
  readonly ingestor: Pick<Ingestor.ProviderEventIngestorV2Shape, "ingestNormalized">;
  readonly physical: Pick<Effect.Success<typeof Physical.make>, "bind">;
  readonly forgetTransfers: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revalidateGuard: (
    threadId: ThreadId,
    publication: {
      readonly previousGeneration: string | null;
      readonly binding: ProviderRuntimeBinding;
      readonly input: RuntimeBindingPublicationInput;
    },
  ) => Effect.Effect<void, ProviderAdapterError>;
  readonly bindGuard: (
    binding: ProviderRuntimeBinding,
    input: RuntimeBindingPublicationInput,
  ) => Effect.Effect<void, ProviderAdapterError>;
}) {
  const retained = new Map<
    string,
    Array<{
      readonly input: RuntimeBindingPublicationInput;
      readonly handle: CapturedRuntimeBindingPublication;
      readonly readCompleted: Effect.Effect<
        OrchestrationV2ProviderThread,
        ProviderRuntimeBindingError
      >;
      completed: boolean;
    }>
  >();
  const failure = (cause: unknown) =>
    new ProviderRuntimeBindingError({
      driver: ports.driver,
      detail:
        "Failed to establish the actual provider runtime binding; native effects must not be replayed.",
      cause,
    });
  const preparation = Semaphore.makeUnsafe(1);
  const prepare = Effect.fn("providerRecovery.preparePublication")(
    function* (input: RuntimeBindingPublicationInput) {
      const key = publicationKey([input.runtimeGeneration, input.providerThread.id]);
      const operations = retained.get(key) ?? [];
      const existing = operations.find(
        (operation) =>
          equivalentThread(operation.input.providerThread, input.providerThread) &&
          sameRequested(operation.input.requested, input.requested) &&
          sameObserved(operation.input.observed, input.observed) &&
          operation.input.producerOrigin === input.producerOrigin &&
          operation.input.physicalProcess === input.physicalProcess,
      );
      if (existing !== undefined && (!existing.completed || existing.input === input))
        return existing.handle;
      if (operations.at(-1)?.completed === false)
        return yield* failure("The unresolved original publication input changed.");
      const reservation = ports.reservations.get(input.runtimeGeneration);
      const thread = input.providerThread;
      const binding = runtimeBinding(thread, input.runtimeGeneration);
      if (
        reservation === undefined ||
        binding === undefined ||
        binding.driver !== ports.driver ||
        thread.nativeThreadRef?.driver !== ports.driver ||
        binding.providerInstanceId !== ports.instanceId ||
        binding.providerSessionId !== ports.providerSessionId ||
        input.requested.providerInstanceId !== ports.instanceId ||
        input.requested.providerDriver !== ports.driver
      )
        return yield* failure("The launch reservation or native ownership was lost.");
      const expectedGeneration = reservation.bindings.has(thread.id)
        ? input.runtimeGeneration
        : (reservation.previous.get(thread.id) ?? null);
      if (reservation.invalidated.has(thread.id))
        return yield* failure("Another producer already owns this native conversation.");
      const predecessor = yield* ports.readThread(binding.threadId, thread.id);
      if ((predecessor?.runtimeIdentity?.runtimeGeneration ?? null) !== expectedGeneration)
        return yield* failure("The original predecessor was not admitted for this binding.");
      const boundaryId = yield* ports.allocate(binding.threadId);
      const observationId = yield* ports.allocate(binding.threadId);
      // Background tasks can clear while a thread loads; never overwrite stored rosters from
      // the pre-load providerThread snapshot.
      const {
        pendingBackgroundTasks: _staleTasks,
        unconfirmedBackgroundTasks: _staleUnconfirmed,
        ...threadWithoutRoster
      } = thread;
      const boundaryThread: OrchestrationV2ProviderThread = {
        ...threadWithoutRoster,
        ...(predecessor === undefined
          ? {
              ...(thread.pendingBackgroundTasks === undefined
                ? {}
                : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
              ...(thread.unconfirmedBackgroundTasks === undefined
                ? {}
                : { unconfirmedBackgroundTasks: thread.unconfirmedBackgroundTasks }),
            }
          : {
              ...(predecessor.pendingBackgroundTasks === undefined
                ? {}
                : { pendingBackgroundTasks: predecessor.pendingBackgroundTasks }),
              ...(predecessor.unconfirmedBackgroundTasks === undefined
                ? {}
                : { unconfirmedBackgroundTasks: predecessor.unconfirmedBackgroundTasks }),
            }),
        runtimeIdentity: {
          runtimeGeneration: input.runtimeGeneration,
          requested: input.requested,
          observed: unobservedRuntimeIdentity(),
        },
      };
      const canonicalizeThread = Schema.decodeEffect(OrchestrationV2ProviderThread);
      const canonicalBoundaryThread = yield* canonicalizeThread(boundaryThread);
      const boundary = {
        id: boundaryId,
        type: "provider-thread.updated" as const,
        threadId: binding.threadId,
        occurredAt: yield* DateTime.now,
        payload: boundaryThread,
      };
      const observedEvent: ProviderAdapterEvent = {
        type: "runtime_identity.observed",
        driver: ports.driver,
        binding,
        requested: input.requested,
        observed: input.observed,
      };
      if (input.producerOrigin !== undefined)
        Origin.stampProviderEvent(observedEvent, { producer: input.producerOrigin });
      const revalidate = Effect.gen(function* () {
        if (
          retained.get(key)?.at(-1)?.handle !== handle ||
          ports.reservations.get(input.runtimeGeneration) !== reservation ||
          reservation.invalidated.has(thread.id)
        )
          return yield* failure(
            "The original launch reservation no longer owns this conversation.",
          );
        yield* ports.revalidateGuard(binding.threadId, {
          previousGeneration: expectedGeneration,
          binding,
          input,
        });
        yield* Origin.revalidateProviderEventOrigin(observedEvent, {
          driver: ports.driver,
          instanceId: ports.instanceId,
          providerSessionId: ports.providerSessionId,
        });
      });
      const readEvent = (eventId: EventId) =>
        ports.events
          .read({
            eventId,
            threadId: binding.threadId,
            eventType: "provider-thread.updated",
            limit: 1,
          })
          .pipe(
            Stream.runCollect,
            Effect.map((events) => events[0]?.event),
          );
      const assertCurrent = Effect.gen(function* () {
        yield* revalidate;
        const current = yield* ports.readThread(binding.threadId, thread.id);
        const currentBinding =
          current === undefined ? undefined : runtimeBinding(current, input.runtimeGeneration);
        if (
          current?.runtimeIdentity?.runtimeGeneration !== input.runtimeGeneration ||
          current.nativeThreadRef?.driver !== ports.driver ||
          currentBinding === undefined ||
          !equivalentBinding(binding, currentBinding) ||
          !sameRequested(current.runtimeIdentity.requested, input.requested)
        )
          return yield* failure("Another producer already owns this native conversation.");
        return current;
      });
      const stripRoster = (value: OrchestrationV2ProviderThread): OrchestrationV2ProviderThread => {
        const {
          pendingBackgroundTasks: _pending,
          unconfirmedBackgroundTasks: _unconfirmed,
          ...rest
        } = value;
        return rest;
      };
      const sameBoundary = (candidate: OrchestrationV2ProviderThread) =>
        canonicalizeThread(candidate).pipe(
          Effect.map(
            (canonical) =>
              canonical.runtimeIdentity?.runtimeGeneration === input.runtimeGeneration &&
              sameRequested(canonical.runtimeIdentity.requested, input.requested) &&
              sameObserved(
                canonical.runtimeIdentity.observed,
                canonicalBoundaryThread.runtimeIdentity!.observed,
              ) &&
              equivalentThread(
                {
                  ...stripRoster(canonical),
                  runtimeIdentity: canonicalBoundaryThread.runtimeIdentity,
                },
                stripRoster(canonicalBoundaryThread),
              ),
          ),
        );
      let inFlight:
        | Deferred.Deferred<Exit.Exit<OrchestrationV2ProviderThread, ProviderRuntimeBindingError>>
        | undefined;
      const attempt: Effect.Effect<OrchestrationV2ProviderThread, ProviderRuntimeBindingError> =
        Effect.gen(function* () {
          yield* revalidate;
          const committedBoundary = yield* readEvent(boundaryId);
          if (committedBoundary === undefined) {
            const current = yield* ports.readThread(binding.threadId, thread.id);
            if ((current?.runtimeIdentity?.runtimeGeneration ?? null) !== expectedGeneration)
              return yield* failure("The original predecessor changed before binding publication.");
            yield* revalidate;
            const written = yield* ports.sink.write({
              runtimeIdentityBoundary: {
                expectedGeneration,
                ...(predecessor === undefined
                  ? {}
                  : {
                      expectedActiveProviderThreadId: thread.id,
                      expectedProviderThreadIdentity: {
                        id: predecessor.id,
                        appThreadId: predecessor.appThreadId,
                        driver: predecessor.driver,
                        providerInstanceId: predecessor.providerInstanceId,
                        providerSessionId: predecessor.providerSessionId,
                        nativeThreadRef: predecessor.nativeThreadRef,
                      },
                    }),
              },
              events: [boundary],
            });
            if (written.length === 0)
              return yield* failure("The native binding boundary did not commit.");
          } else if (
            committedBoundary.type !== "provider-thread.updated" ||
            !(yield* sameBoundary(committedBoundary.payload))
          ) {
            return yield* failure(
              "The retained boundary event does not match its original publication.",
            );
          }
          yield* assertCurrent;
          yield* ports.forgetTransfers(binding.threadId);
          reservation.bindings.set(thread.id, binding.threadId);
          const committedObservation = yield* readEvent(observationId);
          if (committedObservation === undefined) {
            yield* assertCurrent;
            yield* ports.ingestor.ingestNormalized({
              providerSessionId: ports.providerSessionId,
              providerInstanceId: ports.instanceId,
              threadId: binding.threadId,
              event: observedEvent,
              runtimeIdentityEventId: observationId,
            });
          } else {
            const identity =
              committedObservation.type === "provider-thread.updated"
                ? committedObservation.payload
                : undefined;
            const observedBinding =
              identity === undefined
                ? undefined
                : runtimeBinding(identity, input.runtimeGeneration);
            if (
              identity?.runtimeIdentity?.runtimeGeneration !== input.runtimeGeneration ||
              observedBinding === undefined ||
              !equivalentBinding(binding, observedBinding) ||
              !sameRequested(identity?.runtimeIdentity?.requested, input.requested) ||
              !sameObserved(identity?.runtimeIdentity?.observed, input.observed)
            )
              return yield* failure(
                "The retained observation event does not match its original publication.",
              );
          }
          const committed = yield* assertCurrent;
          if (!sameObserved(committed.runtimeIdentity?.observed, input.observed))
            return yield* failure("The runtime identity observation did not commit.");
          yield* ports.bindGuard(binding, input);
          yield* assertCurrent;
          yield* ports.physical.bind(binding, input.physicalProcess);
          const result = yield* assertCurrent;
          const retainedEntry = retained.get(key)?.at(-1);
          if (retainedEntry?.handle === handle) retainedEntry.completed = true;
          return result;
        }).pipe(Effect.mapError(failure));
      const complete: Effect.Effect<OrchestrationV2ProviderThread, ProviderRuntimeBindingError> =
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (inFlight === undefined) {
              const completion =
                Deferred.makeUnsafe<
                  Exit.Exit<OrchestrationV2ProviderThread, ProviderRuntimeBindingError>
                >();
              inFlight = completion;
              yield* attempt.pipe(
                Effect.exit,
                Effect.flatMap((result) =>
                  Effect.sync(() => {
                    inFlight = undefined;
                  }).pipe(Effect.andThen(Deferred.succeed(completion, result))),
                ),
                Effect.forkDetach({ startImmediately: true }),
              );
              return yield* restore(Deferred.await(completion)).pipe(Effect.flatten);
            }
            return yield* restore(Deferred.await(inFlight)).pipe(Effect.flatten);
          }),
        );
      const handle: CapturedRuntimeBindingPublication = { binding, complete };
      const readCompleted = assertCurrent.pipe(
        Effect.filterOrElse(
          (current) => sameObserved(current.runtimeIdentity?.observed, input.observed),
          () => failure("The completed runtime identity observation changed."),
        ),
        Effect.mapError(failure),
      );
      retained.set(key, [...operations, { input, handle, readCompleted, completed: false }]);
      return handle;
    },
    Effect.mapError(failure),
    preparation.withPermits(1),
  );
  return {
    prepare,
    readCompleted: Effect.fn("providerRecovery.readCompletedPublication")(function* (
      handle: CapturedRuntimeBindingPublication,
    ) {
      const key = publicationKey([
        handle.binding.runtimeGeneration,
        handle.binding.providerThreadId,
      ]);
      const operation = retained.get(key)?.at(-1);
      if (operation?.handle !== handle)
        return yield* failure("The completed publication is not the original latest operation.");
      if (!operation.completed) return null;
      return yield* operation.readCompleted;
    }),
    bind: (input: RuntimeBindingPublicationInput) =>
      prepare(input).pipe(Effect.flatMap((publication) => publication.complete)),
  };
}
