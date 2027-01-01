import { RemoteEnvironmentAuthorization } from "../../authorization/service.ts";
import { unusedAuthorization } from "./unusedAuthorization.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
} from "../../connection/catalog.ts";
import * as Connectivity from "../../connection/connectivity.ts";
import * as ConnectionDriver from "../../connection/driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as ConnectionResolver from "../../connection/resolver.ts";
import { connectionRoutes, entryWithRoutes } from "../../connection/routes.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as ConnectionWakeups from "../../connection/wakeups.ts";
import { CloudSession, type CloudSessionIdentity } from "../../platform/capabilities.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import * as RpcSession from "../../rpc/session.ts";
import { createEnvironmentCatalogAtoms } from "../../state/connections.ts";
import {
  createEnvironmentQueryAtomFamily,
  environmentConnectionAtom,
} from "../../state/runtime.ts";
import { makeFakePlatform } from "../../../testkit/FakePlatform.ts";

const environmentId = EnvironmentId.make("connect-recovery-test");
const preferred = new RelayConnectionTarget({ environmentId, label: "Recovery test" });
const fallback = new SshConnectionTarget({
  environmentId,
  label: preferred.label,
  connectionId: "ssh:fallback",
});
const preferredOnly: ConnectionCatalogEntry = {
  target: preferred,
  profile: Option.none(),
  enabled: true,
};
const entry: ConnectionCatalogEntry = {
  ...preferredOnly,
  alternateRoutes: [{ target: fallback, profile: Option.none() }],
};
const unavailable = () =>
  new ConnectionTransientError({
    reason: "relay-unavailable",
    detail: "Synthetic Connect failure.",
  });

const drain = Effect.forEach(Array.from({ length: 60 }), () => Effect.yieldNow, { discard: true });

const makeHarness = Effect.fn("ConnectRecoveryTest.makeHarness")(function* (options?: {
  readonly probe?: RpcSession.RpcSession["probe"];
  readonly http?: HttpClient.HttpClient;
  readonly initialEntry?: ConnectionCatalogEntry;
}) {
  const identity = yield* Ref.make<Option.Option<CloudSessionIdentity>>(
    Option.some({ accountId: "account-a" }),
  );
  const wakeups =
    yield* SubscriptionRef.make<ConnectionWakeups.ConnectionWakeup>("network-changed");
  const lock = yield* Semaphore.make(1);
  const preflightStarted = yield* Deferred.make<void>();
  const consuming = yield* Deferred.make<void>();
  const consumeGate = yield* Deferred.make<void>();
  const initialEntry = options?.initialEntry ?? (options?.probe ? preferredOnly : entry);
  let authoritative: ConnectionCatalogEntry | undefined = initialEntry;
  let restored = false;
  let holdConsumption = false;
  let ownerCalls = 0;
  let cancelled = 0;
  let nextPreparation: Effect.Effect<void, ConnectionAttemptError> = Effect.void;
  let mismatch = false;
  const prepared: Array<PreparedConnection> = [];
  const sockets: Array<PreparedConnection> = [];
  const released: Array<PreparedConnection> = [];
  const closures: Array<Deferred.Deferred<never, ConnectionTransientError>> = [];
  const driver = yield* ConnectionDriver.make.pipe(
    Effect.provideService(Connectivity.Connectivity, {
      status: Effect.succeed("online" as const),
      changes: Stream.never,
    }),
    Effect.provideService(ConnectionWakeups.ConnectionWakeups, { changes: Stream.never }),
    Effect.provideService(RemoteEnvironmentAuthorization, unusedAuthorization),
    Effect.provideService(ConnectionResolver.ConnectionResolver, {
      prepare: (catalog) =>
        Effect.gen(function* () {
          if (
            catalog.target._tag !== "SshConnectionTarget" &&
            catalog.target !== options?.initialEntry?.target
          ) {
            if (!restored) return yield* unavailable();
            yield* Deferred.succeed(preflightStarted, undefined);
            yield* nextPreparation.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  cancelled += 1;
                }),
              ),
            );
          }
          const result: PreparedConnection = {
            environmentId: mismatch ? EnvironmentId.make("wrong-environment") : environmentId,
            label: catalog.target.label,
            target: catalog.target,
            httpBaseUrl: "https://recovery.example.test/",
            socketUrl: `wss://recovery.example.test/one-use-${prepared.length}`,
            httpAuthorization: null,
          };
          prepared.push(result);
          return result;
        }),
      prepareForUpdate: () => Effect.die("Update preparation is outside this test."),
    }),
    Effect.provideService(RpcSession.RpcSessionFactory, {
      connect: (material) =>
        Effect.gen(function* () {
          const closed = yield* Deferred.make<never, ConnectionTransientError>();
          closures.push(closed);
          return yield* Effect.acquireRelease(
            Effect.sync(() => {
              sockets.push(material);
              return {
                client: {} as WsRpcProtocolClient,
                initialConfig: options?.probe
                  ? Effect.succeed({
                      environment: { capabilities: { connectionProbe: true } },
                    } as ServerConfig)
                  : Effect.die("No learning in this test."),
                subscribeServerConfig: () => Stream.die("No config stream in this test."),
                socketOpened: Effect.void,
                ready: Effect.void,
                probe: options?.probe ?? Effect.void,
                inboundFrames: Effect.succeed(0),
                awaitingReply: Effect.succeed(false),
                closed: Deferred.await(closed),
              } satisfies RpcSession.RpcSession;
            }),
            () =>
              Effect.sync(() => {
                released.push(material);
              }),
          );
        }),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      options?.http ??
        HttpClient.make(() => Effect.die("Recovery must not make an extra descriptor request.")),
    ),
  );
  const start = (scope?: Scope.Scope) => {
    const make = EnvironmentSupervisor.make(initialEntry, {
      initiallyDesired: true,
      betterRouteEntryOwner: {
        withCurrentEntry: (use) =>
          Effect.gen(function* () {
            ownerCalls += 1;
            if (holdConsumption && ownerCalls === 3) {
              yield* Deferred.succeed(consuming, undefined);
              yield* Deferred.await(consumeGate);
            }
            return yield* lock.withPermits(1)(use(() => authoritative));
          }),
      },
    }).pipe(
      Effect.provideService(
        ConnectionDriver.ConnectionDriver,
        options?.probe
          ? { ...driver, checkHost: () => Effect.succeed("answered" as const) }
          : driver,
      ),
      Effect.provideService(Connectivity.Connectivity, {
        status: Effect.succeed("online" as const),
        changes: Stream.never,
      }),
      Effect.provideService(ConnectionWakeups.ConnectionWakeups, {
        changes: SubscriptionRef.changes(wakeups).pipe(Stream.drop(1)),
      }),
      Effect.provideService(CloudSession, {
        identity: Ref.get(identity),
        clerkToken: Effect.die("No token read in this test."),
      }),
    );
    return scope === undefined ? make : Scope.provide(make, scope);
  };
  return {
    start,
    driver,
    identity,
    sockets,
    prepared,
    released,
    preflightStarted,
    consuming,
    cancelled: () => cancelled,
    ownerCalls: () => ownerCalls,
    restore: (options?: {
      preparation?: Effect.Effect<void, ConnectionAttemptError>;
      holdConsumption?: boolean;
      mismatch?: boolean;
    }) => {
      restored = true;
      nextPreparation = options?.preparation ?? Effect.void;
      holdConsumption = options?.holdConsumption ?? false;
      mismatch = options?.mismatch ?? false;
    },
    replaceEntry: (next: ConnectionCatalogEntry | undefined) =>
      lock.withPermits(1)(
        Effect.sync(() => {
          authoritative = next;
        }),
      ),
    wake: SubscriptionRef.set(wakeups, "network-changed"),
    activate: SubscriptionRef.set(wakeups, "application-active"),
    resume: SubscriptionRef.set(wakeups, "application-active-long"),
    releaseConsumption: Deferred.succeed(consumeGate, undefined),
    closeFirstSession: Effect.suspend(() => Deferred.fail(closures[0]!, unavailable())),
  };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
const connected = (
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  generation = 1,
) =>
  SubscriptionRef.changes(supervisor.state).pipe(
    Stream.filter((state) => state.phase === "connected" && state.generation === generation),
    Stream.runHead,
    Effect.asVoid,
  );
const unchanged = (
  harness: Harness,
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  session: RpcSession.RpcSession,
) => {
  expect(Option.getOrThrow(SubscriptionRef.getUnsafe(supervisor.session))).toBe(session);
  expect(SubscriptionRef.getUnsafe(supervisor.state).phase).toBe("connected");
  expect(SubscriptionRef.getUnsafe(supervisor.state).generation).toBe(1);
  expect(Option.getOrThrow(SubscriptionRef.getUnsafe(supervisor.prepared)).target).toBe(fallback);
  // A rejected route may have connected beside the fallback; it must be closed again.
  expect(harness.released).toEqual(harness.sockets.slice(1));
};

describe("Connect preferred route recovery through the production driver and supervisor", () => {
  it.effect.each(["ready", "failed", "signed out", "account changed", "origin recovered"] as const)(
    "switches a silent direct HTTP origin only to a verified Relay (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const direct = { environmentId, label: preferred.label, connectionId: "bearer:direct" };
        let checks = 0;
        let silent = false;
        const h = yield* makeHarness({
          initialEntry: {
            target: new BearerConnectionTarget(direct),
            profile: Option.some(
              new BearerConnectionProfile({
                ...direct,
                httpBaseUrl: "https://recovery.example.test/",
                wsBaseUrl: "wss://recovery.example.test/",
              }),
            ),
            alternateRoutes: [{ target: preferred, profile: Option.none() }],
            enabled: true,
          },
          http: HttpClient.make((request) =>
            Effect.sync(() => {
              const answered = !silent || (++checks === 2 && scenario === "origin recovered");
              return HttpClientResponse.fromWeb(
                request,
                answered
                  ? Response.json({
                      environmentId,
                      label: preferred.label,
                      platform: { os: "linux", arch: "x64" },
                      serverVersion: "0.0.0-test",
                      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                      capabilities: { repositoryIdentity: true },
                    })
                  : new Response(null, { status: 503 }),
              );
            }),
          ),
        });
        const supervisor = yield* h.start();
        yield* connected(supervisor);
        expect(h.sockets[0]?.target._tag).toBe("BearerConnectionTarget");
        silent = true;
        h.restore({
          preparation:
            scenario === "failed"
              ? Effect.fail(unavailable())
              : scenario === "account changed"
                ? Ref.set(h.identity, Option.some({ accountId: "account-b" }))
                : Effect.void,
        });
        if (scenario === "signed out") yield* Ref.set(h.identity, Option.none());
        yield* supervisor.checkHttpOrigin!;
        yield* drain;
        expect(yield* Deferred.isDone(h.preflightStarted)).toBe(scenario !== "signed out");
        if (scenario === "ready") {
          yield* connected(supervisor, 2);
          expect(h.sockets[1]?.target).toBe(preferred);
          expect(h.released).toEqual([h.sockets[0]]);
        } else {
          expect(h.sockets).toHaveLength(1);
          expect(h.released).toHaveLength(0);
          expect(checks).toBe(scenario === "origin recovered" ? 2 : 1);
        }
      }),
  );

  it.effect("prepares restored unchecked Connect exactly once without opening a socket", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.restore();
      expect(yield* h.driver.preflightForRecovery!(entry, connectionRoutes(entry)[0]!)).toBe(true);
      expect(h.prepared).toHaveLength(1);
      expect(h.sockets).toHaveLength(0);
    }),
  );

  it.effect(
    "recovers unchecked Connect with fresh switch preparation and no descriptor request",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const supervisor = yield* h.start();
        yield* connected(supervisor);
        h.restore({ holdConsumption: true });
        yield* h.wake;
        yield* Deferred.await(h.consuming);
        // The preferred route is up beside the fallback, which stays live until confirmation.
        expect(h.prepared).toHaveLength(3);
        expect(h.sockets).toHaveLength(2);
        expect(h.released).toHaveLength(0);
        expect(SubscriptionRef.getUnsafe(supervisor.state).generation).toBe(1);
        yield* h.releaseConsumption;
        yield* connected(supervisor, 2);
        expect(h.prepared).toHaveLength(3);
        expect(h.sockets).toHaveLength(2);
        expect(h.sockets[1]).toBe(h.prepared[2]);
        expect(h.sockets[1]).not.toBe(h.prepared[1]);
        expect(h.sockets[1]!.target).toBe(preferred);
        yield* drain;
        expect(h.released).toEqual([h.sockets[0]]);
      }),
  );

  it.effect.each(["failure", "hung", "mismatch", "incompatible"] as const)(
    "preserves the fallback when Connect preflight is %s",
    (failure) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const supervisor = yield* h.start();
        yield* connected(supervisor);
        const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        h.restore({
          mismatch: failure === "mismatch",
          preparation:
            failure === "hung"
              ? Effect.never
              : failure === "failure"
                ? Effect.fail(unavailable())
                : failure === "incompatible"
                  ? Effect.fail(
                      new ConnectionBlockedError({
                        reason: "unsupported",
                        detail: "Synthetic incompatible descriptor.",
                      }),
                    )
                  : Effect.void,
        });
        yield* h.wake;
        yield* Deferred.await(h.preflightStarted);
        if (failure === "hung") yield* TestClock.adjust("15 seconds");
        yield* drain;
        unchanged(h, supervisor, session);
        if (failure === "hung") expect(h.cancelled()).toBe(1);
      }),
  );

  const mutations = [
    "account",
    "same-account-relogin",
    "catalog",
    "profile",
    "order",
    "route-removed",
    "remove-recreate",
    "disabled",
    "ineligible",
  ] as const;
  const recoveryChanges = mutations.flatMap((mutation) =>
    (["during preparation", "after enqueue"] as const).map((when) => ({ mutation, when })),
  );
  it.effect.each(recoveryChanges)(
    "rejects $mutation changes $when without changing fallback or preferred selection",
    ({ mutation, when }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const h = yield* makeHarness();
        const supervisor = yield* h.start();
        yield* connected(supervisor);
        const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        h.restore({
          preparation: when === "during preparation" ? Deferred.await(gate) : Effect.void,
          holdConsumption: when === "after enqueue",
        });
        yield* h.wake;
        yield* Deferred.await(when === "during preparation" ? h.preflightStarted : h.consuming);
        if (mutation === "account" || mutation === "same-account-relogin") {
          yield* Ref.set(h.identity, Option.none());
          yield* Ref.set(
            h.identity,
            Option.some({ accountId: mutation === "account" ? "account-b" : "account-a" }),
          );
        } else {
          const routes = connectionRoutes(entry);
          const changed =
            mutation === "order"
              ? entryWithRoutes(entry, routes.toReversed())
              : mutation === "route-removed"
                ? entryWithRoutes(entry, [routes[1]!])
                : mutation === "disabled"
                  ? { ...entry, enabled: false }
                  : mutation === "ineligible"
                    ? { ...entry, unsupportedReason: "Synthetic incompatible catalog." }
                    : mutation === "profile"
                      ? {
                          ...entry,
                          alternateRoutes: [
                            {
                              target: fallback,
                              profile: Option.some(
                                new BearerConnectionProfile({
                                  connectionId: fallback.connectionId,
                                  environmentId,
                                  label: fallback.label,
                                  httpBaseUrl: "https://changed.example.test/",
                                  wsBaseUrl: "wss://changed.example.test/",
                                }),
                              ),
                            },
                          ],
                        }
                      : { ...entry };
          if (mutation === "remove-recreate") yield* h.replaceEntry(undefined);
          yield* h.replaceEntry(changed);
        }
        yield* Deferred.succeed(gate, undefined);
        yield* h.releaseConsumption;
        yield* drain;
        unchanged(h, supervisor, session);
        expect(h.sockets).toHaveLength(when === "after enqueue" ? 2 : 1);
        // A later independent replacement still follows catalog order, proving
        // the stale signal did not leave a hidden preferred-route override.
        h.restore({ preparation: Effect.fail(unavailable()) });
        yield* h.closeFirstSession;
        yield* drain;
        yield* TestClock.adjust("2 seconds");
        yield* connected(supervisor, 2);
        expect(h.sockets.at(-1)!.target).toBe(fallback);
      }),
  );

  it.effect("keeps the account epoch valid across ordinary token refresh", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const supervisor = yield* h.start();
      yield* connected(supervisor);
      h.restore({ holdConsumption: true });
      yield* h.wake;
      yield* Deferred.await(h.consuming);
      const sameIdentity = Option.getOrThrow(yield* Ref.get(h.identity));
      yield* Ref.set(h.identity, Option.some(sameIdentity));
      yield* h.releaseConsumption;
      yield* connected(supervisor, 2);
      expect(h.sockets[1]!.target).toBe(preferred);
    }),
  );

  it.effect("requires a present Connect identity", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const supervisor = yield* h.start();
      yield* connected(supervisor);
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      yield* Ref.set(h.identity, Option.none());
      h.restore();
      yield* h.wake;
      yield* drain;
      unchanged(h, supervisor, session);
      expect(h.prepared).toHaveLength(1);
    }),
  );

  it.effect.each(["during preparation", "after enqueue"] as const)(
    "does not apply an old lease observation to its replacement %s",
    (when) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const h = yield* makeHarness();
        const supervisor = yield* h.start();
        yield* connected(supervisor);
        h.restore({
          preparation: when === "during preparation" ? Deferred.await(gate) : Effect.void,
          holdConsumption: when === "after enqueue",
        });
        yield* h.wake;
        yield* Deferred.await(when === "during preparation" ? h.preflightStarted : h.consuming);
        h.restore({ preparation: Effect.fail(unavailable()) });
        yield* h.closeFirstSession;
        yield* drain;
        yield* TestClock.adjust("2 seconds");
        yield* connected(supervisor, 2);
        const replacement = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        yield* Deferred.succeed(gate, undefined);
        yield* h.releaseConsumption;
        yield* drain;
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(replacement);
        expect(SubscriptionRef.getUnsafe(supervisor.state).generation).toBe(2);
        expect(h.sockets.at(-1)!.target).toBe(fallback);
        expect(new Set(h.released)).toEqual(new Set(h.sockets.slice(0, -1)));
      }),
  );

  it.effect.each(["during preparation", "after enqueue"] as const)(
    "cancels old recovery when a supervisor is recreated with the same numeric generation %s",
    (when) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const parentScope = yield* Scope.Scope;
        const oldScope = yield* Scope.fork(parentScope);
        const old = yield* h.start(oldScope);
        yield* connected(old);
        h.restore({
          preparation: when === "during preparation" ? Effect.never : Effect.void,
          holdConsumption: when === "after enqueue",
        });
        yield* h.wake;
        yield* Deferred.await(when === "during preparation" ? h.preflightStarted : h.consuming);
        yield* Scope.close(oldScope, Exit.void);
        if (when === "during preparation") expect(h.cancelled()).toBe(1);
        h.restore({ preparation: Effect.fail(unavailable()) });
        const replacement = yield* h.start();
        yield* connected(replacement);
        yield* h.releaseConsumption;
        yield* drain;
        expect(SubscriptionRef.getUnsafe(old.state).generation).toBe(1);
        expect(SubscriptionRef.getUnsafe(replacement.state).generation).toBe(1);
        expect(h.released).toEqual(h.sockets.slice(0, -1));
        expect(Option.getOrThrow(yield* SubscriptionRef.get(replacement.prepared)).target).toBe(
          fallback,
        );
      }),
  );

  it.effect("keeps the fallback and the five-minute cooldown after a failed actual switch", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const supervisor = yield* h.start();
      yield* connected(supervisor);
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      let preparations = 0;
      h.restore({
        // The check prepares once; the switch's own preparation then fails.
        preparation: Effect.suspend(() =>
          ++preparations === 1 ? Effect.void : Effect.fail(unavailable()),
        ),
      });
      yield* h.wake;
      yield* drain;
      expect(preparations).toBe(2);
      unchanged(h, supervisor, session);
      const preparedCount = h.prepared.length;
      h.restore();
      yield* h.wake;
      yield* drain;
      expect(h.prepared).toHaveLength(preparedCount);
      expect(h.sockets).toHaveLength(1);
      yield* TestClock.adjust("5 minutes");
      yield* h.wake;
      yield* connected(supervisor, 2);
      expect(h.sockets[1]!.target).toBe(preferred);
    }),
  );

  it.effect("retains scoped preflight cancellation", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.restore({ preparation: Effect.never });
      const fiber = yield* Effect.forkChild(
        h.driver.preflightForRecovery!(entry, connectionRoutes(entry)[0]!),
      );
      yield* Deferred.await(h.preflightStarted);
      yield* Fiber.interrupt(fiber);
      expect(h.cancelled()).toBe(1);
      expect(h.sockets).toHaveLength(0);
    }),
  );

  it.effect("does not admit unchecked SSH or cleartext credential routes", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.restore();
      expect(yield* h.driver.preflightForRecovery!(entry, connectionRoutes(entry)[1]!)).toBe(false);
      const secureTarget = new BearerConnectionTarget({
        environmentId,
        label: preferred.label,
        connectionId: "paired",
      });
      const clearTarget = new BearerConnectionTarget({
        environmentId,
        label: preferred.label,
        connectionId: "learned:clear@paired",
      });
      const profile = (connectionId: string, httpBaseUrl: string) =>
        Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId,
            label: preferred.label,
            httpBaseUrl,
            wsBaseUrl: "wss://synthetic.example.test/",
          }),
        );
      const clearEntry: ConnectionCatalogEntry = {
        target: secureTarget,
        profile: profile("paired", "https://secure.example.test/"),
        alternateRoutes: [
          {
            target: clearTarget,
            profile: profile(clearTarget.connectionId, "http://192.168.1.12/"),
          },
        ],
        enabled: true,
      };
      expect(
        yield* h.driver.preflightForRecovery!(clearEntry, connectionRoutes(clearEntry)[1]!),
      ).toBe(false);
      expect(h.prepared).toHaveLength(0);
      expect(h.sockets).toHaveLength(0);
    }),
  );

  it.effect(
    "preserves silent refusal and answered preparation with one total preflight deadline",
    () =>
      Effect.gen(function* () {
        let descriptorId = EnvironmentId.make("different-environment");
        let requests = 0;
        const h = yield* makeHarness({
          http: HttpClient.make((request) =>
            Effect.sleep("2 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  requests += 1;
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      environmentId: descriptorId,
                      label: preferred.label,
                      platform: { os: "linux", arch: "x64" },
                      serverVersion: "0.0.0-test",
                      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                      capabilities: { repositoryIdentity: true },
                    }),
                  );
                }),
              ),
            ),
          ),
        });
        const publicRoute = {
          target: new BearerConnectionTarget({
            environmentId,
            label: preferred.label,
            connectionId: "public",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "descriptor-only",
              environmentId,
              label: preferred.label,
              httpBaseUrl: "https://public.example.test/",
              wsBaseUrl: "wss://public.example.test/",
            }),
          ),
        };
        h.restore();
        const silent = yield* Effect.forkChild(h.driver.preflightForRecovery!(entry, publicRoute));
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(silent)).toBe(false);
        expect(h.prepared).toHaveLength(0);
        descriptorId = environmentId;
        const answered = yield* Effect.forkChild(
          h.driver.preflightForRecovery!(entry, publicRoute),
        );
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(answered)).toBe(true);
        expect(h.prepared).toHaveLength(1);
        h.restore({ preparation: Effect.never });
        const bounded = yield* Effect.forkChild(h.driver.preflightForRecovery!(entry, publicRoute));
        yield* TestClock.adjust("2 seconds");
        yield* drain;
        yield* TestClock.adjust("13 seconds");
        expect(yield* Fiber.join(bounded)).toBe(false);
        expect(h.cancelled()).toBe(1);
        expect(requests).toBe(3);
        expect(h.sockets).toHaveLength(0);
      }),
  );
});

describe("EnvironmentSupervisor wake recovery", () => {
  const failedProbe = Effect.fail(
    new ConnectionTransientError({ reason: "transport", detail: "Probe failed" }),
  );
  const start = Effect.fnUntraced(function* (
    probe: RpcSession.RpcSession["probe"] = failedProbe,
    preparation: Effect.Effect<void, ConnectionAttemptError> = Effect.void,
  ) {
    const h = yield* makeHarness({ probe });
    h.restore({ preparation });
    const supervisor = yield* h.start().pipe(
      Effect.provideService(Random.Random, {
        nextDoubleUnsafe: () => 1 - Number.EPSILON,
        nextIntUnsafe: () => 0,
      }),
    );
    return { ...h, supervisor, state: SubscriptionRef.get(supervisor.state) };
  });

  it.effect("wakes a lost session without resetting the attempt during preparation", () =>
    Effect.gen(function* () {
      const h = yield* start();
      yield* connected(h.supervisor);
      const gate = yield* Deferred.make<void>();
      h.restore({ preparation: Deferred.await(gate) });
      yield* h.closeFirstSession;
      yield* TestClock.adjust("0 millis");
      expect((yield* h.state).phase).toBe("backoff");
      yield* h.activate;
      yield* TestClock.adjust("0 millis");
      expect(yield* h.state).toMatchObject({ phase: "connecting", stage: "preparing", attempt: 2 });
      yield* Deferred.succeed(gate, undefined);
      yield* connected(h.supervisor, 2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the retry deadline across a failed probe and repeated wakes", () =>
    Effect.gen(function* () {
      const h = yield* start(failedProbe, Effect.fail(unavailable()));
      yield* TestClock.adjust("0 millis");
      expect((yield* h.state).phase).toBe("backoff");
      h.restore();
      yield* TestClock.adjust("2 seconds");
      yield* connected(h.supervisor);
      yield* h.resume;
      yield* TestClock.adjust("1 millis");
      const waiting = yield* h.state;
      expect(waiting).toMatchObject({ phase: "backoff", attempt: 2, retryAt: 6_000 });
      yield* h.resume;
      yield* h.activate;
      yield* TestClock.adjust("3998 millis");
      expect(yield* h.state).toEqual(waiting);
      yield* TestClock.adjust("1 millis");
      expect(yield* h.state).toMatchObject({ phase: "connected", attempt: 3 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["activate", "resume"] as const)(
    "opening the app retries a long backoff at once without lengthening it (%s)",
    (wake) =>
      Effect.gen(function* () {
        const h = yield* start(failedProbe, Effect.fail(unavailable()));
        yield* TestClock.adjust("70 seconds");
        const waiting = yield* h.state;
        expect(waiting).toMatchObject({ phase: "backoff", attempt: 6, retryAt: 126_000 });
        // The host is still down, so each wake costs one attempt and the retry keeps its time.
        yield* h[wake];
        yield* TestClock.adjust("36 seconds");
        expect(yield* h.state).toEqual({ ...waiting, attempt: 7 });
        yield* h[wake];
        yield* TestClock.adjust("1 millis");
        expect(yield* h.state).toEqual({ ...waiting, attempt: 8 });
        // Only 20 seconds are left now, so another wake waits them out.
        yield* h[wake];
        yield* TestClock.adjust("1 millis");
        expect(yield* h.state).toEqual({ ...waiting, attempt: 8 });
        // The two extra attempts did not climb the ladder: the next delay is still 128 seconds.
        yield* TestClock.setTime(126_000);
        expect(yield* h.state).toEqual({ ...waiting, attempt: 9, retryAt: 254_000 });
        h.restore();
        yield* h[wake];
        yield* TestClock.adjust("1 millis");
        expect((yield* h.state).phase).toBe("connected");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["silent", "failed"] as const)(
    "limits replacement across repeated wakes with a %s probe",
    (kind) =>
      Effect.gen(function* () {
        const silent = kind === "silent";
        const h = yield* start(silent ? Effect.never : failedProbe);
        yield* connected(h.supervisor);
        yield* silent ? h.resume : h.activate;
        yield* TestClock.adjust(silent ? "150 millis" : "1 millis");
        expect(h.sockets).toHaveLength(2);
        yield* h.resume;
        yield* TestClock.adjust(silent ? "500 millis" : "1 millis");
        expect(h.sockets).toHaveLength(2);
        expect((yield* h.state).phase).toBe("backoff");
        if (silent) return;
        yield* TestClock.adjust("1 second");
        expect(h.sockets).toHaveLength(3);
        yield* TestClock.adjust("30 seconds");
        yield* h.resume;
        yield* TestClock.adjust("1 millis");
        expect(h.sockets).toHaveLength(4);
        expect(yield* h.state).toMatchObject({ phase: "connected", attempt: 1 });
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("live supervisor acquisition and shared connection state", () => {
  const LIVE_ENVIRONMENT_ID = EnvironmentId.make("environment-live-fast-path");
  const LIVE_CONNECTION_ID = "bearer:live-fast-path";
  const EMPTY_CONFIG = {
    environment: { capabilities: {} },
  } as unknown as ServerConfig;

  it.effect(
    "does not block registry.run behind a pending followServerLabel persistence write",
    () =>
      Effect.gen(function* () {
        const platform = yield* makeFakePlatform();
        const driver = Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: (catalogEntry) =>
              Effect.succeed({
                prepared: {
                  environmentId: catalogEntry.target.environmentId,
                  label: catalogEntry.target.label,
                  httpBaseUrl: "https://live.example.test",
                  socketUrl: "wss://live.example.test/ws",
                  httpAuthorization: null,
                  target: catalogEntry.target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.succeed(EMPTY_CONFIG),
                  subscribeServerConfig: () => Stream.never,
                  socketOpened: Effect.void,
                  ready: Effect.void,
                  probe: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              }),
            preflight: () => Effect.succeed("silent"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        );

        const registry = yield* EnvironmentRegistry.make.pipe(
          Effect.provide(Layer.mergeAll(platform.makeLayer(), driver)),
        );

        const target = new BearerConnectionTarget({
          environmentId: LIVE_ENVIRONMENT_ID,
          label: "Initial label",
          connectionId: LIVE_CONNECTION_ID,
        });
        yield* registry.register(
          new BearerConnectionRegistration({
            target,
            profile: new BearerConnectionProfile({
              connectionId: LIVE_CONNECTION_ID,
              environmentId: LIVE_ENVIRONMENT_ID,
              label: "Initial label",
              httpBaseUrl: "https://live.example.test",
              wsBaseUrl: "wss://live.example.test",
            }),
            credential: new BearerConnectionCredential({ token: "token" }),
          }),
        );

        const liveSupervisor = yield* registry.run(
          LIVE_ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );

        const setRoutesStarted = yield* Deferred.make<void>();
        const releaseSetRoutes = yield* Deferred.make<void>();
        platform.storage.beforeSetRoutes = () =>
          Deferred.succeed(setRoutesStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSetRoutes)),
          );

        const labelUpdateFiber = yield* registry
          .followServerLabel(LIVE_ENVIRONMENT_ID, "Server reported label")
          .pipe(Effect.forkScoped);
        yield* Deferred.await(setRoutesStarted);

        // Must acquire the live supervisor without waiting behind `followServerLabel`'s storage I/O.
        const acquiredDuringLabelSave = yield* registry.run(
          LIVE_ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );
        expect(acquiredDuringLabelSave).toBe(liveSupervisor);

        yield* Deferred.succeed(releaseSetRoutes, undefined);
        const updated = yield* Fiber.join(labelUpdateFiber);
        expect(Option.isSome(updated)).toBe(true);
        expect(Option.getOrThrow(updated).target.label).toBe("Server reported label");

        const acquiredAfterLabelSave = yield* registry.run(
          LIVE_ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );
        expect(acquiredAfterLabelSave).toBe(liveSupervisor);
      }),
  );

  it.effect(
    "keeps environmentConnectionAtom warm when catalog stateAtom is mounted and preserves stateAtom identity on session-only changes",
    () =>
      Effect.gen(function* () {
        const connectedState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        };
        const firstSession = {
          initialConfig: Effect.succeed(EMPTY_CONFIG),
        } as unknown as RpcSession.RpcSession;
        const secondSession = {
          initialConfig: Effect.succeed(EMPTY_CONFIG),
        } as unknown as RpcSession.RpcSession;

        const stateRef = yield* SubscriptionRef.make(connectedState);
        const sessionRef = yield* SubscriptionRef.make(Option.some(firstSession));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new BearerConnectionTarget({
            environmentId: LIVE_ENVIRONMENT_ID,
            label: "Warm environment",
            connectionId: LIVE_CONNECTION_ID,
          }),
          state: stateRef,
          session: sessionRef,
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        let followStreamCalls = 0;
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) =>
          Stream.suspend(() => {
            followStreamCalls += 1;
            return Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            );
          });
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        );
        const catalog = createEnvironmentCatalogAtoms(runtime);
        const atoms = AtomRegistry.make();
        const stateAtom = catalog.stateAtom(LIVE_ENVIRONMENT_ID);
        const unmountState = atoms.mount(stateAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountState();
            atoms.dispose();
          }),
        );
        yield* Effect.yieldNow;

        const initialStateResult = atoms.get(stateAtom);
        expect(AsyncResult.isSuccess(initialStateResult)).toBe(true);
        if (AsyncResult.isSuccess(initialStateResult)) {
          expect(initialStateResult.value).toBe(connectedState);
        }

        const connectionResult = atoms.get(environmentConnectionAtom(runtime, LIVE_ENVIRONMENT_ID));
        expect(AsyncResult.isSuccess(connectionResult)).toBe(true);
        if (AsyncResult.isSuccess(connectionResult)) {
          expect(connectionResult.value?.[0]).toBe(connectedState);
          expect(Option.getOrUndefined(connectionResult.value?.[1] ?? Option.none())).toBe(
            firstSession,
          );
        }

        let queryExecutions = 0;
        const queryFamily = createEnvironmentQueryAtomFamily(runtime, {
          label: "test.warm-connection-query",
          staleTimeMs: 60_000,
          execute: () =>
            Effect.sync(() => {
              queryExecutions += 1;
              return "ready";
            }),
        });
        const queryAtom = queryFamily({ environmentId: LIVE_ENVIRONMENT_ID, input: undefined });
        const unmountQuery = atoms.mount(queryAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountQuery));
        const queryValue = yield* AtomRegistry.getResult(atoms, queryAtom, {
          suspendOnWaiting: true,
        });
        expect(queryValue).toBe("ready");
        expect(queryExecutions).toBe(1);
        expect(followStreamCalls).toBe(1);

        yield* SubscriptionRef.set(sessionRef, Option.some(secondSession));
        yield* Effect.yieldNow;
        expect(atoms.get(stateAtom)).toBe(initialStateResult);
      }),
  );
});
