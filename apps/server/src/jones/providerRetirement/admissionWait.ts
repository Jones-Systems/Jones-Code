import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAdapterError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WriterRetirementError, type Retirement } from "./RetirementLedger.ts";

export class WriterRetirementPendingError extends Schema.TaggedError<WriterRetirementPendingError>()(
  "WriterRetirementPendingError",
  {
    providerSessionId: ProviderSessionId,
    // In-process continuation of the captured record; never another retirement dispatch.
    awaitCompletion: Schema.declare(
      (value): value is Effect.Effect<void, WriterRetirementError | ProviderAdapterError> =>
        Effect.isEffect(value),
    ),
  },
) {
  override get message(): string {
    return `Still awaiting native writer retirement proof for session ${this.providerSessionId}.`;
  }
}

export class WriterRetirementWaitExpiredError extends Schema.TaggedError<WriterRetirementWaitExpiredError>()(
  "WriterRetirementWaitExpiredError",
  { providerSessionId: Schema.optional(ProviderSessionId) },
) {
  override get message(): string {
    const session = this.providerSessionId === undefined ? "" : ` ${this.providerSessionId}`;
    return `The previous provider session${session} is still releasing this conversation. Retirement proof was not observed within ${RETIREMENT_ADMISSION_BUDGET_MS / 1_000} seconds. Please retry.`;
  }
}
export const isWriterRetirementWaitExpired = Schema.is(WriterRetirementWaitExpiredError);
export const isWriterRetirementPending = Schema.is(WriterRetirementPendingError);

// A caller deadline does not fail the retained worker or discard its exact proof observer.
export const awaitWriterRetirement = Effect.fn("jones.awaitWriterRetirement")(function* (
  record: Retirement,
  timeoutMs: number,
) {
  const awaitCompletion = Deferred.await(record.completion);
  yield* awaitCompletion.pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        new WriterRetirementPendingError({
          providerSessionId: record.providerSessionId,
          awaitCompletion,
        }),
    }),
  );
});

// A pending conversation barrier must retain every captured record, including later ones.
export const awaitWriterRetirements = Effect.fn("jones.awaitWriterRetirements")(function* (
  records: ReadonlyArray<Retirement>,
  timeoutMs: number,
) {
  // One lease-bound wait for the entire set. When the caller leaves its lease it
  // rejoins these exact deferreds, including records it hasn't reached yet.
  const first = records[0];
  if (first === undefined) return;
  let current = first;
  const awaitCompletion = Effect.forEach(
    records,
    (record) => {
      current = record;
      return Deferred.await(record.completion);
    },
    { concurrency: 1, discard: true },
  );
  if (timeoutMs === 0) {
    const pending = records.find((record) => !Deferred.isDoneUnsafe(record.completion));
    if (pending !== undefined)
      return yield* new WriterRetirementPendingError({
        providerSessionId: pending.providerSessionId,
        awaitCompletion,
      });
  }
  yield* awaitCompletion.pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        new WriterRetirementPendingError({
          providerSessionId: current.providerSessionId,
          awaitCompletion,
        }),
    }),
  );
});

// One budget spans all retirement barriers in this admission, including their initial waits.
export const RETIREMENT_ADMISSION_BUDGET_MS = 110_000;

/** One start's retirement progress, kept when the start leaves its workspace lease to wait. */
export interface RetirementAdmission {
  /** Set by the first preparation, so starting again never buys a second budget. */
  deadline: number | undefined;
  /** Deduplicate dispatch only. Every new pending barrier must still leave the lease. */
  readonly detached: Set<ProviderSessionId>;
}
export const makeRetirementAdmission = (): RetirementAdmission => ({
  deadline: undefined,
  detached: new Set(),
});

export const awaitRetirementForAdmission = Effect.fn("jones.awaitRetirementForAdmission")(
  function* <E, R, E2, R2>(
    operation: Effect.Effect<void, E, R>,
    deadline: number,
    revalidate: Effect.Effect<void, E2, R2>,
    leaveToWait = false,
  ) {
    // Start the clock before detach, the thread barrier or a writer's grace period.
    // Only the caller is interrupted. The manager owns the detached retirement worker.
    const initial = deadline - (yield* Clock.currentTimeMillis);
    const expired = () => new WriterRetirementWaitExpiredError({});
    if (initial <= 0) return yield* expired();
    const result = yield* Effect.result(
      operation.pipe(Effect.timeoutOrElse({ duration: initial, orElse: expired })),
    );
    if (result._tag === "Success") {
      if ((yield* Clock.currentTimeMillis) >= deadline) return yield* expired();
      return;
    }
    if (!isWriterRetirementPending(result.failure) || leaveToWait)
      return yield* Effect.fail(result.failure);
    const pending = result.failure;
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const expiredPending = () =>
      new WriterRetirementWaitExpiredError({ providerSessionId: pending.providerSessionId });
    if (remaining <= 0) return yield* expiredPending();
    // Run cancellation/currentness must remain responsive even when native closure takes minutes.
    yield* Effect.raceFirst(
      pending.awaitCompletion,
      Effect.forever(Effect.sleep("1 second").pipe(Effect.andThen(revalidate))),
    ).pipe(Effect.timeoutOrElse({ duration: remaining, orElse: expiredPending }));
    if ((yield* Clock.currentTimeMillis) >= deadline) return yield* expiredPending();
  },
);
