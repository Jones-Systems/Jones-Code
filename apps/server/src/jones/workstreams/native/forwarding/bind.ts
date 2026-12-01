import type { WorkstreamsNativeHomeTarget } from "@t3tools/contracts/jones/workstreamsNative";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { NativeStoreAuthority } from "../../../../environment/NativeStoreAuthority.ts";
import * as Bindings from "../store/bindingStore.ts";
import * as Session from "../registry/session.ts";
import { WorkstreamsHomeClient } from "./homeClient.ts";
import type { PeerCallLimits } from "../../../../peer/PeerMcpClient.ts";
/** Explicit source setup calls this after a prior home-side grant. Reads never bind automatically. */
export class Bind extends Context.Service<
  Bind,
  {
    readonly member: (
      target: WorkstreamsNativeHomeTarget,
      expectedVersion: number | null,
      limits: PeerCallLimits,
    ) => Effect.Effect<Bindings.Binding, Session.RegistryError>;
  }
>()("t3/jones/workstreams/native/forwarding/bind") {}
export const layer = Layer.effect(
  Bind,
  Effect.gen(function* () {
    const client = yield* WorkstreamsHomeClient,
      authority = yield* NativeStoreAuthority,
      bindings = yield* Bindings.BindingStore;
    return Bind.of({
      member: Effect.fn("NativeMember.bind")(function* (target, expectedVersion, limits) {
        const old = yield* bindings
          .read()
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "unavailable" })));
        if (
          (old?.binding_version ?? null) !== expectedVersion ||
          (old &&
            (old.registry_instance_id !== target.registry_instance_id ||
              old.owner_id !== target.owner_id))
        )
          return yield* new Session.RegistryError({ code: "registry_mismatch" });
        if (
          old &&
          (old.home_environment_id !== target.home_environment_id ||
            old.home_generation !== target.server_generation)
        )
          return yield* new Session.RegistryError({ code: "generation_mismatch" });
        const tuple = yield* authority.readCurrent.pipe(
          Effect.mapError(() => new Session.RegistryError({ code: "unavailable" })),
        );
        const before = yield* client
          .context(target, limits)
          .pipe(Effect.mapError((e) => new Session.RegistryError({ code: e.code })));
        const result = yield* client
          .bind(target, limits, {
            source: {
              environment_id: tuple.environmentId,
              authority_namespace: tuple.authorityNamespace,
              store_generation: tuple.storeGeneration,
            },
          })
          .pipe(Effect.mapError((e) => new Session.RegistryError({ code: e.code })));
        const after = yield* client
          .context(target, limits)
          .pipe(Effect.mapError((e) => new Session.RegistryError({ code: e.code })));
        if (
          before.principal_id !== result.principal_id ||
          after.principal_id !== result.principal_id ||
          before.grant_version !== after.grant_version ||
          !after.capabilities.permissions.includes("workstreams:write")
        )
          return yield* new Session.RegistryError({ code: "not_granted" });
        if (old?.state === "active" && old.principal_id === result.principal_id) return old;
        const binding: Bindings.Binding = {
          registry_instance_id: target.registry_instance_id,
          owner_id: target.owner_id,
          home_environment_id: target.home_environment_id,
          home_generation: target.server_generation,
          principal_id: result.principal_id,
          binding_version: (expectedVersion ?? 0) + 1,
          state: "active",
        };
        yield* bindings
          .bind(binding, expectedVersion)
          .pipe(Effect.mapError(() => new Session.RegistryError({ code: "generation_mismatch" })));
        return binding;
      }),
    });
  }),
);
