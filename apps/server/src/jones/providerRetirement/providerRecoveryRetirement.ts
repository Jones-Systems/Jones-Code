import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type {
  CapturedRuntimeRetirement,
  ProviderAdapterError,
  RuntimeRetirementReceipt,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const equivalentBinding = Schema.toEquivalence(ProviderRuntimeBinding);

interface Observer {
  readonly binding: ProviderRuntimeBinding;
  readonly completion: Deferred.Deferred<RuntimeRetirementReceipt>;
  readonly handle: CapturedRuntimeRetirement;
  // Dropped once the owner's cleanup succeeded, so a completed capture keeps only its receipt
  // and no longer holds the cleanup closure or the runtime it captured.
  pending: {
    readonly cleanup: Effect.Effect<void, ProviderAdapterError>;
    readonly provedElsewhere: Effect.Effect<RuntimeRetirementReceipt> | undefined;
  } | null;
}

export function makeProviderRecoveryRetirements() {
  const observers: Array<Observer> = [];
  const find = (binding: ProviderRuntimeBinding) =>
    observers.find((entry) => equivalentBinding(entry.binding, binding));
  const settle = (observer: Observer) =>
    Effect.suspend(() => {
      const pending = observer.pending;
      if (pending === null) return Effect.void;
      return pending.cleanup.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (observer.pending === pending) observer.pending = null;
          }),
        ),
      );
    });
  return {
    /**
     * Retains the exact observer for one captured writer. `provedElsewhere` resolves when the
     * owner accepted the writer's end through another path, such as a proven close of its whole
     * session; this observer then reports that receipt instead of waiting for native proof that
     * can no longer arrive.
     */
    retain: (
      binding: ProviderRuntimeBinding,
      cleanup: Effect.Effect<void, ProviderAdapterError>,
      provedElsewhere?: Effect.Effect<RuntimeRetirementReceipt>,
    ): CapturedRuntimeRetirement => {
      const existing = find(binding);
      if (existing !== undefined) return existing.handle;
      const completion = Deferred.makeUnsafe<RuntimeRetirementReceipt>();
      const observer: Observer = {
        binding,
        completion,
        pending: { cleanup, provedElsewhere },
        handle: {
          binding,
          awaitRetired: Effect.suspend(() => {
            const alternative = observer.pending?.provedElsewhere;
            const receipt =
              alternative === undefined
                ? Deferred.await(completion)
                : // The first receipt recorded wins; a later one never replaces it.
                  Effect.raceFirst(
                    Deferred.await(completion),
                    alternative.pipe(
                      Effect.flatMap((proof) => Deferred.succeed(completion, proof)),
                      Effect.andThen(Deferred.await(completion)),
                    ),
                  );
            return receipt.pipe(Effect.tap(() => settle(observer)));
          }),
        },
      };
      observers.push(observer);
      return observer.handle;
    },
    capture: (binding: ProviderRuntimeBinding) => find(binding)?.handle ?? null,
    complete: (receipt: RuntimeRetirementReceipt) => {
      const observer = find(receipt.binding);
      return observer === undefined
        ? Effect.void
        : Deferred.succeed(observer.completion, receipt).pipe(Effect.asVoid);
    },
    /** The owner finished this capture's cleanup itself; later observers need only its receipt. */
    settled: (binding: ProviderRuntimeBinding) => {
      const observer = find(binding);
      if (observer !== undefined && Deferred.isDoneUnsafe(observer.completion))
        observer.pending = null;
    },
  };
}
