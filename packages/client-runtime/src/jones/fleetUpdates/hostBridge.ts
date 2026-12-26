import type {
  FleetActivateInput,
  FleetEnrollmentInput,
  FleetLeaderInput,
  FleetStageInput,
  FleetRetireInput,
  FleetPlanDirectiveInput,
  FleetReleasePlanDirectiveInput,
} from "@t3tools/contracts/jones/fleet-updates";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import type { ConnectionCatalogEntry } from "../../connection/catalog.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../../connection/model.ts";
import { ConnectionResolver } from "../../connection/resolver.ts";
import {
  connectionRouteId,
  routeEntry,
  routeHttpBaseUrl,
  usableRoutes,
} from "../../connection/routes.ts";
import { RemoteEnvironmentAuthorization } from "../../authorization/service.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";
import type { RemoteEnvironmentRequestError } from "../../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../../state/environmentHttpAuth.ts";
import type { JonesOperationBeforeSend } from "../updates/jonesUpdates.ts";
import { JonesUpdateBindingError } from "./updateBridge.ts";

export type FleetHostRequest =
  | { readonly action: "status"; readonly operationId?: string }
  | {
      readonly action: "enroll";
      readonly input: FleetEnrollmentInput;
      readonly beforeSend?: JonesOperationBeforeSend;
    }
  | { readonly action: "stage"; readonly input: FleetStageInput }
  | { readonly action: "retire"; readonly input: FleetRetireInput }
  | { readonly action: "activate"; readonly input: FleetActivateInput }
  | { readonly action: "leader"; readonly input: FleetLeaderInput }
  | {
      readonly action: "releaseDirective";
      readonly input: FleetReleasePlanDirectiveInput;
      readonly beforeSend?: JonesOperationBeforeSend;
    }
  | {
      readonly action: "fenceDirective";
      readonly input: FleetPlanDirectiveInput;
      readonly beforeSend?: JonesOperationBeforeSend;
    }
  | {
      readonly action: "planDirective";
      readonly input: FleetPlanDirectiveInput;
      readonly beforeSend?: JonesOperationBeforeSend;
    };

const isConnectionTransientError = Schema.is(ConnectionTransientError);

function isStatusTransportFailure(error: RemoteEnvironmentRequestError): boolean {
  if (error._tag === "RemoteEnvironmentAuthTimeoutError") return true;
  if (error._tag !== "RemoteEnvironmentAuthFetchError") return false;
  const { cause } = error;
  if (HttpClientError.isHttpClientError(cause)) return cause.reason._tag === "TransportError";
  // HTTP credential renewal can fail before the GET reaches the transport.
  return (
    isConnectionTransientError(cause) &&
    (cause.reason === "network" || cause.reason === "transport" || cause.reason === "timeout")
  );
}

/** Uses the narrow authenticated update transport even when orchestration is incompatible. */
export const requestFleetHost = Effect.fn("clientRuntime.fleetUpdates.requestFleetHost")(function* (
  entry: ConnectionCatalogEntry,
  input: FleetHostRequest,
  options?: { readonly prepared?: PreparedConnection | null },
) {
  const environmentId = entry.target.environmentId;
  if (
    input.action !== "status" &&
    (input.action === "enroll"
      ? input.input.enrollment.environmentId
      : input.input.environmentId) !== environmentId
  ) {
    return yield* new JonesUpdateBindingError({ reason: "environment-changed" });
  }
  const routes = usableRoutes(entry);
  const live = options?.prepared;
  const preferred =
    live?.environmentId === environmentId &&
    live.target.environmentId === environmentId &&
    (live.descriptor === undefined || live.descriptor.environmentId === environmentId)
      ? routes.find(
          (route) =>
            route.target._tag === live.target._tag &&
            connectionRouteId(route.target) === connectionRouteId(live.target) &&
            (route.target._tag === "RelayConnectionTarget" ||
              route.target._tag === "SshConnectionTarget" ||
              routeHttpBaseUrl(route) === live.httpBaseUrl),
        )
      : undefined;
  const ordered = preferred ? [preferred, ...routes.filter((r) => r !== preferred)] : routes;
  let lastFailure: ConnectionAttemptError | RemoteEnvironmentRequestError | undefined;
  for (const route of ordered) {
    if (route.target.environmentId !== environmentId)
      return yield* new JonesUpdateBindingError({ reason: "environment-changed" });
    let prepared: PreparedConnection;
    if (input.action === "status" && live && route === preferred) {
      prepared = live;
    } else {
      const resolver = yield* ConnectionResolver;
      const result = yield* resolver.prepareForUpdate(routeEntry(entry, route)).pipe(Effect.result);
      if (result._tag === "Failure") {
        lastFailure = result.failure;
        continue;
      }
      const { descriptor, prepared: fresh } = result.success;
      if (fresh.environmentId !== environmentId || descriptor.environmentId !== environmentId) {
        return yield* new JonesUpdateBindingError({ reason: "environment-changed" });
      }
      prepared = fresh;
    }
    // A lost mutation reply belongs to reconciliation. Only a GET may change routes after send.
    if (input.action !== "status") return yield* sendFleetHost(prepared, input);
    const read = yield* sendFleetHost(prepared, input).pipe(Effect.result);
    if (read._tag === "Success") {
      if (read.success.environmentId !== environmentId)
        return yield* new JonesUpdateBindingError({ reason: "environment-changed" });
      return read.success;
    }
    if (!isStatusTransportFailure(read.failure)) return yield* read.failure;
    lastFailure = read.failure;
  }
  return yield* (
    lastFailure ??
    new ConnectionBlockedError({ reason: "configuration", detail: "No usable fleet route." })
  );
});

const sendFleetHost = Effect.fn("clientRuntime.fleetUpdates.sendFleetHost")(function* (
  prepared: PreparedConnection,
  input: FleetHostRequest,
) {
  const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
  const beforeSend = "beforeSend" in input ? input.beforeSend : undefined;
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared,
    signer,
    remoteAuthorization,
    group: "jonesFleetUpdates",
    method:
      input.action === "status"
        ? "GET"
        : input.action === "enroll" || input.action === "leader" || input.action === "planDirective"
          ? "PUT"
          : "POST",
    url: (urls) =>
      input.action === "status"
        ? urls.status({
            query: input.operationId === undefined ? {} : { operationId: input.operationId },
          })
        : urls[input.action](),
    timeoutMs: input.action === "stage" ? 20 * 60_000 : 35_000,
    request: Effect.fn("clientRuntime.fleetUpdates.sendAuthorizedRequest")(function* ({
      client,
      headers,
    }) {
      if (beforeSend !== undefined) {
        const permit = yield* Effect.tryPromise({
          try: async () => beforeSend(),
          catch: (cause) => new Cause.UnknownError(cause),
        }).pipe(Effect.orElseSucceed(() => false));
        if (permit !== true)
          return yield* Effect.fail("Fleet update request failed its local check.");
      }
      switch (input.action) {
        case "status":
          return yield* client.status({
            headers,
            query: input.operationId === undefined ? {} : { operationId: input.operationId },
          });
        case "enroll":
          return yield* client.enroll({ headers, payload: input.input });
        case "stage":
          return yield* client.stage({ headers, payload: input.input });
        case "retire":
          return yield* client.retire({ headers, payload: input.input });
        case "activate":
          return yield* client.activate({ headers, payload: input.input });
        case "leader":
          return yield* client.leader({ headers, payload: input.input });
        case "releaseDirective":
          return yield* client.releaseDirective({ headers, payload: input.input });
        case "fenceDirective":
          return yield* client.fenceDirective({ headers, payload: input.input });
        case "planDirective":
          return yield* client.planDirective({ headers, payload: input.input });
      }
    }),
  });
});
