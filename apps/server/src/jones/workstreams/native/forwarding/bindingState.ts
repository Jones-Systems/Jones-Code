import * as Effect from "effect/Effect";
import * as Bindings from "../store/bindingStore.ts";
import * as Session from "../registry/session.ts";
import { targetOf, assertTarget } from "./guard.ts";
import type { WorkstreamsNativeHomeTarget } from "@t3tools/contracts/jones/workstreamsNative";
export const currentBinding = Effect.gen(function* () {
  const binding = yield* (yield* Bindings.BindingStore)
    .read()
    .pipe(Effect.mapError(() => new Session.RegistryError({ code: "unavailable" })));
  if (!binding || binding.state !== "active")
    return yield* new Session.RegistryError({ code: "not_granted" });
  return binding;
});
export const bindingTarget = (
  binding: Omit<Bindings.Binding, "state">,
): WorkstreamsNativeHomeTarget =>
  targetOf({ ...binding, server_generation: binding.home_generation });
export const assertBinding = Effect.fn("bindingState.assertBinding")(
  (target: WorkstreamsNativeHomeTarget) =>
    Effect.gen(function* () {
      const binding = yield* currentBinding;
      yield* assertTarget(bindingTarget(binding), target);
      yield* (yield* Bindings.BindingStore)
        .assertDestination(binding)
        .pipe(Effect.mapError(() => new Session.RegistryError({ code: "generation_mismatch" })));
      return binding;
    }),
);
