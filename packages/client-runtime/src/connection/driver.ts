import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRoutes,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import { issueRemoteWebSocketTicket } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { preflightBetterRoute } from "../jones/connection/betterRouteRecovery.ts";
import { withRouteAttemptBudget } from "../jones/connection/routeAttemptBudget.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

export type RouteOrder = "responsive" | "saved";

/**
 * "saved" waits for each route's check in saved order instead of giving direct
 * routes a shared head start, trading slower relay fallback for saved priority.
 */
export const ConnectionRouteOrder = Context.Reference<RouteOrder>(
  "@t3tools/client-runtime/connection/driver/ConnectionRouteOrder",
  { defaultValue: () => "responsive" },
);

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflightForRecovery?: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<boolean>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
    hasFallback: boolean,
    hasFallbackOnTimeout: Effect.Effect<boolean>,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
) {
  const routes = usableRoutes(entry);
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (
    route: ConnectionRoute,
    hasFallback: boolean,
    hasFallbackOnTimeout: Effect.Effect<boolean>,
  ) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route, hasFallback, hasFallbackOnTimeout).pipe(
      Scope.provide(routeScope),
      Effect.onError((cause) => Scope.close(routeScope, Exit.failCause(cause))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      if (result.failure._tag === "ConnectionTransientError") {
        transient ??= result.failure;
        firstTransient ??= result.failure;
      }
      // A T3 Connect refusal cannot explain why a direct route failed.
      else if (result.failure.hop === "relay" || result.failure.hop === "tunnel")
        relayRefused ??= result.failure;
      else blocked ??= result.failure;
      if (isHostCredentialRefusal(result.failure))
        refusedRouteIds.push(connectionRouteId(route.target));
    }
    return result;
  });
  if (routes.length === 1) {
    const result = yield* attempt(routes[0]!, false, Effect.succeed(false));
    if (result._tag === "Failure") return yield* result.failure;
    return { ...result.success, refusedRouteIds };
  }
  const checkedRoutes = new Map<number, RouteCheck>();
  const checks = yield* Effect.forEach(routes, (route, index) =>
    Effect.forkChild(
      checkRoute(route).pipe(
        Effect.tap((check) => Effect.sync(() => void checkedRoutes.set(index, check))),
      ),
    ),
  );
  const headStart =
    routeOrder === "responsive"
      ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
      : undefined;
  // A timeout is transient: only routes that answer their checks remain
  // eligible. Read the existing checks at expiry, so a late answer still counts.
  const hasFallbackOnTimeout = (indices: ReadonlyArray<number>) =>
    Effect.forEach(indices, (index) => Fiber.join(checks[index]!)).pipe(
      Effect.map((results) => results.some((check) => check !== "silent")),
    );
  const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
  const stillSilent: typeof silent = [];
  for (const [index, route] of routes.entries()) {
    const checked = Fiber.join(checks[index]!);
    const check = yield* headStart === undefined
      ? checked
      : Effect.raceFirst(checked, Fiber.join(headStart).pipe(Effect.as<RouteCheck>("silent")));
    if (check === "silent") {
      (headStart === undefined ? stillSilent : silent).push({ route, index });
      continue;
    }
    const remaining = [
      ...[...silent, ...stillSilent].map(({ index }) => index),
      ...routes.slice(index + 1).map((_, offset) => index + 1 + offset),
    ];
    // Pending checks are potential fallbacks; the timeout policy resolves them
    // before deciding whether to interrupt this route.
    const result = yield* attempt(
      route,
      remaining.some((index) => transient === undefined || checkedRoutes.get(index) !== "silent"),
      hasFallbackOnTimeout(remaining),
    );
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    // An incompatible server is the same server on every route.
    if (result.failure.reason === "unsupported") return yield* result.failure;
  }
  while (silent.length > 0) {
    const { candidate, position, check } = yield* Effect.raceAllFirst(
      silent.map((candidate, position) =>
        Fiber.join(checks[candidate.index]!).pipe(
          Effect.map((check) => ({ candidate, position, check })),
        ),
      ),
    );
    silent.splice(position, 1);
    if (check === "silent") {
      stillSilent.push(candidate);
      continue;
    }
    // A route that answered late still has the routes whose checks are pending or silent behind it.
    const remaining = [...silent, ...stillSilent].map(({ index }) => index);
    const result = yield* attempt(
      candidate.route,
      remaining.some((index) => transient === undefined || checkedRoutes.get(index) !== "silent"),
      hasFallbackOnTimeout(remaining),
    );
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
  }
  stillSilent.sort((left, right) => left.index - right.index);
  for (const [position, { route }] of stillSilent.entries()) {
    // A route still silent after its whole check can hold the attempt open far
    // longer than the check did. Once another route failed in a way that
    // retries, the retry reaches it sooner than waiting here would.
    if (transient !== undefined) break;
    const result = yield* attempt(route, position < stillSilent.length - 1, Effect.succeed(false));
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
    // A route that never answered cannot explain why a host that answered refused.
    if ((blocked ?? relayRefused) !== undefined) transient = undefined;
  }
  return yield* (
    transient ??
    blocked ??
    firstTransient ??
    relayRefused ??
    new ConnectionTransientError({
      reason: "endpoint-unavailable",
      ...translatableDetail(
        msg`${{ host: entry.target.label }} did not answer on any saved route.`,
      ),
    })
  );
});

export const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.filterOrElse(
      (check): check is Exclude<RouteCheck, "answered"> => check !== "answered",
      () =>
        prepare.pipe(
          Effect.as<RoutePreflight>("ready"),
          Effect.catch((error) =>
            Effect.succeed<RoutePreflight>(
              isHostCredentialRefusal(error) ? "refused" : "unprepared",
            ),
          ),
        ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const routeOrder = yield* ConnectionRouteOrder;
  const httpClient = yield* HttpClient.HttpClient;

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (httpBaseUrl: string, environmentId: string, keepsItsHost: boolean) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  const probeDirectBearerHandshakeFailure = (
    prepared: PreparedConnection,
    bearerToken: string,
    transportError: ConnectionAttemptError,
  ) =>
    // Direct-header WebSockets skip /api/auth/websocket-ticket on the happy path, so
    // an HTTP 401/403 upgrade rejection surfaces as a generic transport error until probed.
    issueRemoteWebSocketTicket({
      httpBaseUrl: prepared.httpBaseUrl,
      bearerToken,
      use: "rpc",
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.mapError((error) =>
        mapRemoteEnvironmentError(
          error,
          prepared.target._tag === "SshConnectionTarget" ? "ssh" : "direct",
        ),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.matchEffect({
        onSuccess: () => Effect.fail(transportError),
        onFailure: (mapped) =>
          Effect.fail(
            mapped._tag === "ConnectionBlockedError" &&
              (mapped.reason === "authentication" || mapped.reason === "permission")
              ? mapped
              : transportError,
          ),
      }),
    );

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      (route, hasFallback, hasFallbackOnTimeout) => {
        // Direct-header WebSockets report an HTTP upgrade rejection as a transport error;
        // probe the ticket endpoint so an auth failure surfaces as one.
        const probeDirectBearer =
          (prepared: PreparedConnection) =>
          <A, R>(effect: Effect.Effect<A, ConnectionAttemptError, R>) => {
            const directBearerToken =
              prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
                ? prepared.httpAuthorization.token
                : undefined;
            return directBearerToken === undefined
              ? effect
              : effect.pipe(
                  Effect.catchIf(
                    (error) =>
                      error._tag === "ConnectionTransientError" && error.reason === "transport",
                    (transportError) =>
                      probeDirectBearerHandshakeFailure(
                        prepared,
                        directBearerToken,
                        transportError,
                      ),
                  ),
                );
          };
        return withRouteAttemptBudget(
          hasFallback,
          Effect.gen(function* () {
            yield* reportProgress({ stage: "preparing" });
            const prepared = yield* resolver.prepare(routeEntry(entry, route));
            yield* reportProgress({ stage: "opening", prepared });
            const session = yield* sessions.connect(prepared).pipe(probeDirectBearer(prepared));
            return { prepared, session } satisfies RouteConnection;
          }),
          (lease) =>
            Effect.gen(function* () {
              const { prepared, session } = lease;
              yield* reportProgress({ stage: "synchronizing", prepared, session });
              yield* session.ready.pipe(probeDirectBearer(prepared));
              // The server closes a socket when its session expires, unless the same key renewed it.
              const authorization = prepared.httpAuthorization;
              if (authorization?._tag === "Dpop") {
                yield* remote
                  .renewDpopBeforeExpiry({
                    expectedEnvironmentId: prepared.environmentId,
                    expiresAtEpochMs: authorization.expiresAtEpochMs,
                    ...(authorization.directConnection === undefined
                      ? {}
                      : { directConnection: authorization.directConnection }),
                  })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Could not renew the connection's credential.", { error }),
                    ),
                    Effect.forkScoped,
                  );
              }
              return lease;
            }),
          hasFallbackOnTimeout,
        );
      },
      routeOrder,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  const preflightForRecovery = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightBetterRoute(entry, route, checkRoute(entry, route), resolver.prepare);

  return ConnectionDriver.of({ connect, preflight, preflightForRecovery, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
