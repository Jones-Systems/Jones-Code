import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as RpcHttp from "../../rpc/http.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import type { RpcSession } from "../../rpc/session.ts";
import { createHistoryMirrorAtoms } from "./state.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("history-mirror-source"),
  label: "Mirror source",
  httpBaseUrl: "https://mirror-source.example.test",
  wsBaseUrl: "wss://mirror-source.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: `${TARGET.wsBaseUrl}/ws`,
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};

const LISTS = [
  { read: "grants", method: "jones.historyMirror.listGrants", scope: AuthAccessReadScope },
  {
    read: "subscriptions",
    method: "jones.historyMirror.listSubscriptions",
    scope: AuthOrchestrationReadScope,
  },
  { read: "routes", method: "jones.historyMirror.listRoutes", scope: AuthOrchestrationReadScope },
] as const;

/**
 * A connected environment whose session grants exactly `scopes`. The grant check is the real one:
 * the session state is fetched over HTTP and `RpcPermissionGuard` is whatever the atoms install.
 */
const makeHarness = Effect.fn("TestHistoryMirrorState.makeHarness")(function* (
  scopes: readonly AuthEnvironmentScope[],
) {
  const sent: string[] = [];
  const reply = (method: string, value: unknown) => () =>
    Effect.sync(() => {
      sent.push(method);
      return value;
    });
  const client = {
    "jones.historyMirror.listGrants": reply("jones.historyMirror.listGrants", { grants: [] }),
    "jones.historyMirror.listSubscriptions": reply("jones.historyMirror.listSubscriptions", {
      subscriptions: [],
    }),
    "jones.historyMirror.listRoutes": reply("jones.historyMirror.listRoutes", { routes: [] }),
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  } as unknown as RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    checkHttpOrigin: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const sessionState: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    scopes: [...scopes],
    permissions: [...scopes],
  };
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async () => Response.json(sessionState)),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const atoms = createHistoryMirrorAtoms(runtime);
  const settle = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) => {
    const unmount = registry.mount(atom);
    return AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.ensuring(Effect.sync(unmount)),
    );
  };
  const target = { environmentId: TARGET.environmentId, input: {} };
  // Each list's settled answer, or the failure that ended it.
  const read = (
    list: (typeof LISTS)[number]["read"],
  ): Effect.Effect<{ readonly value: unknown } | { readonly error: unknown }> => {
    const outcome = {
      onSuccess: (value: unknown) => ({ value }),
      onFailure: (error: unknown) => ({ error }),
    };
    switch (list) {
      case "grants":
        return Effect.match(settle(atoms.grants(target)), outcome);
      case "subscriptions":
        return Effect.match(settle(atoms.subscriptions(target)), outcome);
      case "routes":
        return Effect.match(settle(atoms.routes(target)), outcome);
    }
  };
  return { read, sent };
});

describe("createHistoryMirrorAtoms", () => {
  it.effect("lists grants, subscriptions and routes when the session holds their scopes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([AuthAccessReadScope, AuthOrchestrationReadScope]);
      expect(yield* harness.read("grants")).toEqual({ value: { grants: [] } });
      expect(yield* harness.read("subscriptions")).toEqual({ value: { subscriptions: [] } });
      expect(yield* harness.read("routes")).toEqual({ value: { routes: [] } });
      expect(harness.sent).toEqual(LISTS.map(({ method }) => method));
    }),
  );

  it.effect.each(LISTS)("lists $read with only its own $scope grant", ({ read, method, scope }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([scope]);
      expect(yield* harness.read(read)).toEqual({ value: { [read]: [] } });
      expect(harness.sent).toEqual([method]);
    }),
  );

  it.effect.each(LISTS)(
    "denies $read before sending when the session lacks $scope",
    ({ read, scope }) =>
      Effect.gen(function* () {
        const held = [AuthAccessReadScope, AuthOrchestrationReadScope].filter(
          (candidate) => candidate !== scope,
        );
        const harness = yield* makeHarness(held);
        expect(yield* harness.read(read)).toMatchObject({
          error: {
            _tag: "EnvironmentAuthorizationError",
            requiredScope: scope,
            message: expect.stringContaining(`This connection requires ${scope}.`),
          },
        });
        expect(harness.sent).toEqual([]);
      }),
  );
});
