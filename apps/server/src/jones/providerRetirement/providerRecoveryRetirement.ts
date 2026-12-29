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

export function makeProviderRecoveryRetirements() {
  const observers: Array<{
    readonly binding: ProviderRuntimeBinding;
    readonly completion: Deferred.Deferred<RuntimeRetirementReceipt, ProviderAdapterError>;
    readonly handle: CapturedRuntimeRetirement;
  }> = [];
  const find = (binding: ProviderRuntimeBinding) =>
    observers.find((entry) => equivalentBinding(entry.binding, binding));
  return {
    retain: (
      binding: ProviderRuntimeBinding,
      cleanup: Effect.Effect<void, ProviderAdapterError>,
    ): CapturedRuntimeRetirement => {
      const existing = find(binding);
      if (existing !== undefined) return existing.handle;
      const completion = Deferred.makeUnsafe<RuntimeRetirementReceipt, ProviderAdapterError>();
      const handle = {
        binding,
        awaitRetired: Deferred.await(completion).pipe(Effect.tap(() => cleanup)),
      };
      observers.push({ binding, completion, handle });
      return handle;
    },
    capture: (binding: ProviderRuntimeBinding) => find(binding)?.handle ?? null,
    refuse: (handle: CapturedRuntimeRetirement, failure: ProviderAdapterError) => {
      const index = observers.findIndex((entry) => entry.handle === handle);
      if (index < 0) return;
      const [observer] = observers.splice(index, 1);
      Deferred.doneUnsafe(observer!.completion, Effect.fail(failure));
    },
    complete: (receipt: RuntimeRetirementReceipt) => {
      const observer = find(receipt.binding);
      return observer === undefined
        ? Effect.void
        : Deferred.succeed(observer.completion, receipt).pipe(Effect.asVoid);
    },
  };
}
