import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

// Follows the exact failure a finalizer raised. A scope close only aggregates its finalizers'
// causes, so the failure itself is what links a failed close to the proof that may still come.
const lateProofs = new WeakMap<object, Effect.Effect<void>>();

/**
 * Keeps a finalizer's bounded failure while its original work goes on. `proof` completes only
 * once everything this finalizer failed to confirm is confirmed, and otherwise never does.
 */
export const failingUntilProved = <A, E, R>(
  finalizer: Effect.Effect<A, E, R>,
  proof: Effect.Effect<void>,
) =>
  finalizer.pipe(
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        for (const reason of cause.reasons) {
          if (!Cause.isDieReason(reason)) continue;
          const { defect } = reason;
          if (typeof defect === "object" && defect !== null) lateProofs.set(defect, proof);
        }
      }),
    ),
  );

/** The proof that settles a failed close, or undefined when any part of it can never be proved. */
export function lateRetirementProof(cause: Cause.Cause<unknown>): Effect.Effect<void> | undefined {
  const proofs = new Set<Effect.Effect<void>>();
  for (const reason of cause.reasons) {
    const defect = Cause.isDieReason(reason) ? reason.defect : undefined;
    const proof =
      typeof defect === "object" && defect !== null ? lateProofs.get(defect) : undefined;
    if (proof === undefined) return undefined;
    proofs.add(proof);
  }
  return proofs.size === 0 ? undefined : Effect.all([...proofs], { discard: true });
}
