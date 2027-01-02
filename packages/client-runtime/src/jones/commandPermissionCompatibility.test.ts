import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createCommandPermissions } from "../state/commandPermissions.ts";
import { EnvironmentSessions } from "../state/environmentSessions.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";

const env = EnvironmentId.make("target");
const target = new PrimaryConnectionTarget({
  environmentId: env,
  label: "Target environment",
  httpBaseUrl: "https://target.example.test",
  wsBaseUrl: "wss://target.example.test",
});
const prepared: PreparedConnection = {
  environmentId: env,
  label: target.label,
  target,
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: target.wsBaseUrl,
  httpAuthorization: null,
};
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});

it.effect("requires access management to link or forget environments", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let currentSession = grant(true);
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry, {
            networkStatus,
            run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
          } as unknown as EnvironmentRegistry["Service"]),
          Layer.succeed(EnvironmentSessions, {
            initialConfig: () => Stream.make(Option.none()),
            preparedConnection: () => Stream.make(Option.some(prepared)),
            transportSession: () => Stream.make(Option.some({} as RpcSession)),
            sessionGeneration: () => Stream.make(1),
            authorize: () => Effect.void,
          }),
          layerRemoteHttpClient(async () => Response.json(currentSession)),
        ),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const sessionAtom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(env);
      yield* AtomRegistry.mount(registry, sessionAtom);
      yield* AtomRegistry.getResult(registry, sessionAtom);
      for (const method of [WS_METHODS.peerLinksLink, WS_METHODS.peerLinksUnlink]) {
        const peerLinks = createCommandPermissions(runtime, method);
        expect(registry.get(peerLinks.permissionAtom(env))).toBe(false);
        expect(
          (yield* peerLinks.authorize(registry, env).pipe(Effect.flip)).requiredPermission,
        ).toBe(AuthAccessWriteScope);
      }
      currentSession = {
        ...grant(false),
        scopes: [AuthAccessWriteScope],
        permissions: [AuthAccessWriteScope],
      };
      registry.refresh(sessionAtom);
      yield* AtomRegistry.getResult(registry, sessionAtom, { suspendOnWaiting: true });
      const link = createCommandPermissions(runtime, WS_METHODS.peerLinksLink);
      expect(registry.get(link.permissionAtom(env))).toBe(true);
      yield* link.authorize(registry, env);
    }),
  ),
);
