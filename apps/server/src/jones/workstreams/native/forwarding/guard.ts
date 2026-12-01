import * as Wire from "@t3tools/contracts";
import type {
  WorkstreamsNativeHomeTarget,
  WorkstreamsNativeRelay,
} from "@t3tools/contracts/jones/workstreamsNative";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Mcp from "../../../../mcp/McpInvocationContext.ts";
import { NativeHome, type AdmittedCaller } from "../mode/authorityMode.ts";
import * as Store from "../store/registryStore.ts";
import * as Database from "../store/sql.ts";
import * as Session from "../registry/session.ts";

/** Supplied only by the peer authenticator after resolving an owner-approved session binding.
 * Neither a tool argument, a link label nor remoteOrigin establishes this identity.
 */
export class PeerLinkAuthContext extends Context.Service<
  PeerLinkAuthContext,
  {
    readonly session_id: string;
    readonly environment_id: string;
    readonly expected_home: WorkstreamsNativeHomeTarget;
  }
>()("t3/jones/workstreams/native/forwarding/guard/PeerLinkAuthContext") {}
export const targetOf = (home: WorkstreamsNativeHomeTarget): WorkstreamsNativeHomeTarget => ({
  registry_instance_id: home.registry_instance_id,
  owner_id: home.owner_id,
  home_environment_id: home.home_environment_id,
  server_generation: home.server_generation,
});
export const assertTarget = (
  actual: WorkstreamsNativeHomeTarget,
  expected: WorkstreamsNativeHomeTarget,
): Effect.Effect<void, Session.RegistryError> => {
  if (
    actual.registry_instance_id !== expected.registry_instance_id ||
    actual.owner_id !== expected.owner_id ||
    actual.home_environment_id !== expected.home_environment_id
  )
    return Effect.fail(new Session.RegistryError({ code: "registry_mismatch" }));
  return actual.server_generation === expected.server_generation
    ? Effect.void
    : Effect.fail(new Session.RegistryError({ code: "generation_mismatch" }));
};
export class Guard extends Context.Service<
  Guard,
  {
    readonly authorize: (
      permission: "workstreams:read" | "workstreams:write",
      relay?: WorkstreamsNativeRelay,
      allowUnbound?: boolean,
    ) => Effect.Effect<
      {
        readonly caller: AdmittedCaller;
        readonly context: Store.RegistryContext;
        readonly grant: typeof Wire.WorkstreamOwnerGrant.Type;
      },
      Session.RegistryError
    >;
  }
>()("t3/jones/workstreams/native/forwarding/guard") {}
const denied = () => new Session.RegistryError({ code: "not_granted" });
export const layer = Layer.effect(
  Guard,
  Effect.gen(function* () {
    const home = yield* NativeHome,
      store = yield* Store.RegistryStore,
      db = yield* Database.NativeSql;
    return Guard.of({
      authorize: Effect.fn("ForwardGuard.authorize")((permission, relay, allowUnbound = false) =>
        db
          .transaction(
            home,
            Effect.gen(function* () {
              const auth = yield* Effect.serviceOption(PeerLinkAuthContext),
                invocation = yield* Effect.serviceOption(Mcp.McpInvocationContext);
              if (Option.isNone(auth) || Option.isNone(invocation)) return yield* denied();
              const link = auth.value,
                scope = invocation.value,
                client = scope.client;
              if (
                home.served_by_environment_id !== home.home_environment_id ||
                scope.environmentId !== home.served_by_environment_id ||
                scope.thread ||
                !client?.linked ||
                client.sessionId !== link.session_id ||
                !scope.capabilities.has("orchestration")
              )
                return yield* denied();
              if (
                permission === "workstreams:write" &&
                (client.access === "read-only" ||
                  Mcp.clientModeCeiling(client).interactionMode === "plan")
              )
                return yield* denied();
              yield* assertTarget(link.expected_home, targetOf(home));
              if (relay && (relay.hop !== 1 || relay.source_environment_id !== link.environment_id))
                return yield* new Session.RegistryError({
                  code: relay.hop !== 1 ? "hop_limit" : "foreign_thread_claim",
                });
              if (
                relay?.linked_origin_environment_id !== null &&
                relay?.linked_origin_environment_id !== undefined &&
                relay.origin.kind !== "agent"
              )
                return yield* denied();
              const context = yield* store.context(home);
              if (!context || context.state !== "active")
                return yield* new Session.RegistryError({
                  code: context?.state === "importing" ? "import_incomplete" : "fenced",
                });
              yield* assertTarget(context, targetOf(home));
              const principals = (yield* store.listPlain(home, "principals")).filter(
                (p) => p.environment_id === link.environment_id && p.kind === "environment",
              );
              if (principals.length !== 1) return yield* denied();
              const principal = String(principals[0]!.principal_id);
              const row = (yield* store.listPlain(home, "grants"))
                .filter((g) => g.principal_id === principal)
                .toSorted((a, b) => Number(b.grant_version) - Number(a.grant_version))[0];
              if (!row) return yield* denied();
              const permissions = yield* decodeJsonWorkstreamOwnerGrantfieldspermissions(
                String(row.permissions),
              ).pipe(Effect.mapError(denied));
              const grant = yield* decodeWorkstreamOwnerGrant({
                ...row,
                owner_id: home.owner_id,
                permissions,
              }).pipe(Effect.mapError(denied));
              if (grant.state !== "active" || !grant.permissions.includes(permission))
                return yield* denied();
              const binding = (yield* store.listPlain(home, "source_bindings"))
                .filter((b) => b.provider === "t3" && b.source_instance_id === link.environment_id)
                .toSorted((a, b) => Number(b.binding_version) - Number(a.binding_version))[0];
              if (!allowUnbound && (!binding || binding.state !== "active")) return yield* denied();
              return {
                caller: {
                  principal_id: principal,
                  source_environment_id: link.environment_id,
                  binding_version: Number(binding?.binding_version ?? 0),
                  origin: relay?.origin ?? { kind: "agent" },
                },
                context,
                grant,
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isRegistryError(cause)
                ? cause
                : new Session.RegistryError({ code: "unavailable", cause }),
            ),
          ),
      ),
    });
  }),
);
/** Wrap the existing local session at composition; linked requests can never fall back to it. */
export const sessionLayer = Layer.effect(
  Session.Session,
  Effect.gen(function* () {
    const local = yield* Session.Session,
      guard = yield* Guard;
    return Session.Session.of({
      authorize: Effect.fn("ForwardGuard.session")(function* (caller, permission) {
        const scope = yield* Effect.serviceOption(Mcp.McpInvocationContext);
        if (Option.isNone(scope) || !scope.value.client?.linked)
          return yield* local.authorize(caller, permission);
        const admitted = yield* guard.authorize(permission);
        if (
          caller.principal_id !== admitted.caller.principal_id ||
          caller.source_environment_id !== admitted.caller.source_environment_id ||
          caller.binding_version !== admitted.caller.binding_version
        )
          return yield* denied();
        return {
          context: admitted.context,
          authorization: {
            owner_id: admitted.context.owner_id,
            actor: { principal_id: caller.principal_id },
            grant: admitted.grant,
            server_generation: admitted.context.server_generation,
          },
        };
      }),
    });
  }),
);

const decodeJsonWorkstreamOwnerGrantfieldspermissions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Wire.WorkstreamOwnerGrant.fields.permissions),
);
const decodeWorkstreamOwnerGrant = Schema.decodeUnknownEffect(Wire.WorkstreamOwnerGrant);
const isRegistryError = Schema.is(Session.RegistryError);
