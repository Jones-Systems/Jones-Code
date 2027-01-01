import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  BearerConnectionCredential,
  DpopConnectionCredential,
  type ConnectionRegistration,
  type ConnectionRoute,
  type ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import { connectionRouteId, RELAY_ROUTE_ID, routesAfterRemoving } from "../connection/routes.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: BearerConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

const StoredDirectDpopCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: DpopConnectionCredential,
});

export const MAX_CONNECTION_COMPATIBILITY_HINTS = 128;
const MAX_COMPATIBILITY_ROUTES = 16;
const MAX_ROUTE_BINDING_LENGTH = 16_384;
const MAX_ROUTE_IDENTITY_LENGTH = 256;

/** Historical presentation only; this record supplies no connection or update authority. */
export const StoredConnectionCompatibilityHint = Schema.Struct({
  environmentId: EnvironmentId.check(Schema.isMaxLength(MAX_ROUTE_IDENTITY_LENGTH)),
  routeBinding: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_ROUTE_BINDING_LENGTH),
  ),
  kind: Schema.Literal("outdated-update"),
});
export type StoredConnectionCompatibilityHint = typeof StoredConnectionCompatibilityHint.Type;

const decodeCompatibilityHint = Schema.decodeUnknownOption(StoredConnectionCompatibilityHint, {
  onExcessProperty: "error",
});

/** Invalid independent records are ignored without involving catalog recovery. */
export function decodeConnectionCompatibilityHints(
  value: unknown,
): ReadonlyArray<StoredConnectionCompatibilityHint> {
  if (!Array.isArray(value) || value.length > MAX_CONNECTION_COMPATIBILITY_HINTS) return [];
  const result: StoredConnectionCompatibilityHint[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const hint = Option.getOrNull(decodeCompatibilityHint(candidate));
    if (hint === null) continue;
    const key = JSON.stringify([hint.environmentId, hint.routeBinding]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(hint);
  }
  return result;
}

function boundedRouteIdentity(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ROUTE_IDENTITY_LENGTH;
}

function compatibilityEndpoint(value: string, protocols: ReadonlyArray<string>): string | null {
  if (value.length > 2_048) return null;
  try {
    const url = new URL(value);
    // Credentials and query/fragment payloads never become persisted hint identity.
    if (!protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Binds saved routes in preference order, including their profile configuration.
 * Labels and credential contents are excluded; primary connections are not saved routes.
 */
export function connectionCompatibilityRouteBinding(
  routes: ReadonlyArray<ConnectionRoute>,
): string | null {
  if (routes.length === 0 || routes.length > MAX_COMPATIBILITY_ROUTES) return null;
  const environmentId = routes[0]!.target.environmentId;
  if (!boundedRouteIdentity(environmentId)) return null;
  const identities: unknown[] = [];
  const seen = new Set<string>();
  for (const { target, profile: routeProfile } of routes) {
    if (target.environmentId !== environmentId || target._tag === "PrimaryConnectionTarget")
      return null;
    const key = target._tag === "RelayConnectionTarget" ? target._tag : target.connectionId;
    if (!boundedRouteIdentity(key) || seen.has(key)) return null;
    seen.add(key);
    if (target._tag === "RelayConnectionTarget") {
      identities.push([target._tag]);
      continue;
    }
    const profile = Option.getOrNull(routeProfile);
    if (
      profile === null ||
      profile.connectionId !== target.connectionId ||
      profile.environmentId !== environmentId
    )
      return null;
    if (target._tag === "BearerConnectionTarget") {
      if (profile._tag !== "BearerConnectionProfile") return null;
      const http = compatibilityEndpoint(profile.httpBaseUrl, ["http:", "https:"]);
      const ws = compatibilityEndpoint(profile.wsBaseUrl, ["ws:", "wss:"]);
      if (http === null || ws === null) return null;
      identities.push([
        target._tag,
        target.connectionId,
        http,
        ws,
        profile.learned === true,
        profile.authorization ?? null,
      ]);
    } else {
      if (profile._tag !== "SshConnectionProfile") return null;
      const { alias, hostname, username, port } = profile.target;
      if (
        !boundedRouteIdentity(alias) ||
        !boundedRouteIdentity(hostname) ||
        (username !== null && !boundedRouteIdentity(username)) ||
        (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535))
      )
        return null;
      identities.push([target._tag, target.connectionId, alias, hostname, username, port]);
    }
  }
  const binding = JSON.stringify(["saved-routes-v1", environmentId, identities]);
  return binding.length <= MAX_ROUTE_BINDING_LENGTH ? binding : null;
}

export const StoredLastConnectedRoute = Schema.Struct({
  environmentId: EnvironmentId,
  routeId: Schema.String,
});
export type StoredLastConnectedRoute = typeof StoredLastConnectedRoute.Type;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  // Keep credentials readable by older clients that do not know the direct DPoP tag.
  directDpopCredentials: Schema.optionalKey(Schema.Array(StoredDirectDpopCredential)),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  // Pull request routing grants. The field name predates the rename and stays, so older and
  // newer clients sharing this document keep reading and revoking the same grants.
  githubRoutingPermissions: Schema.optionalKey(Schema.Array(StoredPullRequestRoutingPermission)),
  disabledEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Environments removed on this device. T3 Connect does not add these back by itself.
  removedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  // Environments the T3 Connect account stopped listing. Their data stays for when it lists them
  // again, and goes with a sign-out.
  unlistedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  pinnedEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  lastConnectedRoutes: Schema.optionalKey(Schema.Array(StoredLastConnectedRoute)),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
});

export function catalogCompatibilityRouteBinding(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): string | null {
  return connectionCompatibilityRouteBinding(
    catalogRoutes(document, environmentId).map((target) => ({
      target,
      profile:
        target._tag === "RelayConnectionTarget"
          ? Option.none()
          : Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === target.connectionId),
            ),
    })),
  );
}

/** Joins independent historical records to the current saved route configuration. */
export function listConnectionCompatibilityHints(
  document: ConnectionCatalogDocument,
  hints: unknown,
): ReadonlyArray<StoredConnectionCompatibilityHint> {
  return decodeConnectionCompatibilityHints(hints).filter(
    (hint) => catalogCompatibilityRouteBinding(document, hint.environmentId) === hint.routeBinding,
  );
}

/** Only the dedicated hint store is replaced; callers serialize its read and write. */
export function setConnectionCompatibilityHintInRecords(
  records: unknown,
  environmentId: EnvironmentId,
  routeBinding: string,
  kind: StoredConnectionCompatibilityHint["kind"] | null,
): ReadonlyArray<StoredConnectionCompatibilityHint> {
  const hint = Option.getOrNull(
    decodeCompatibilityHint({
      environmentId,
      routeBinding,
      kind: kind ?? "outdated-update",
    }),
  );
  if (hint === null) return decodeConnectionCompatibilityHints(records);
  const remaining = decodeConnectionCompatibilityHints(records).filter(
    (value) => value.environmentId !== environmentId || value.routeBinding !== routeBinding,
  );
  if (kind === null) return remaining;
  if (remaining.length >= MAX_CONNECTION_COMPATIBILITY_HINTS) return remaining;
  return [...remaining, hint];
}

export function putConnectionProfileInCatalog(
  document: ConnectionCatalogDocument,
  profile: ConnectionProfile,
): ConnectionCatalogDocument {
  return {
    ...document,
    profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
  };
}

export function removeConnectionProfileFromCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
): ConnectionCatalogDocument {
  return {
    ...document,
    profiles: removeCatalogValue(document.profiles, (value) => value.connectionId, connectionId),
  };
}

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

export function connectionCredentialFromCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
): Option.Option<ConnectionCredential> {
  return Option.fromUndefinedOr(
    document.credentials.find((value) => value.connectionId === connectionId)?.credential ??
      document.directDpopCredentials?.find((value) => value.connectionId === connectionId)
        ?.credential,
  );
}

function withoutConnectionCredentials(
  document: ConnectionCatalogDocument,
  shouldRemove: (connectionId: string) => boolean,
): ConnectionCatalogDocument {
  const { directDpopCredentials, ...base } = document;
  const direct = directDpopCredentials?.filter((value) => !shouldRemove(value.connectionId));
  return {
    ...base,
    credentials: document.credentials.filter((value) => !shouldRemove(value.connectionId)),
    ...(direct !== undefined && direct.length > 0 ? { directDpopCredentials: direct } : {}),
  };
}

export function removeConnectionCredentialFromCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
): ConnectionCatalogDocument {
  return withoutConnectionCredentials(document, (stored) => stored === connectionId);
}

export function putConnectionCredentialInCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
  credential: ConnectionCredential,
): ConnectionCatalogDocument {
  const next = removeConnectionCredentialFromCatalog(document, connectionId);
  return credential._tag === "BearerConnectionCredential"
    ? { ...next, credentials: [...next.credentials, { connectionId, credential }] }
    : {
        ...next,
        directDpopCredentials: [
          ...(next.directDpopCredentials ?? []),
          { connectionId, credential },
        ],
      };
}

function connectionIdOf(target: ConnectionTarget): string | null {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

function routeKey(target: ConnectionTarget): string {
  return connectionIdOf(target) ?? target._tag;
}

function removeRouteMetadata(
  document: ConnectionCatalogDocument,
  removed: ReadonlyArray<ConnectionTarget>,
): ConnectionCatalogDocument {
  const connectionIds = new Set(removed.flatMap((target) => connectionIdOf(target) ?? []));
  const relayRemoved = removed.some((target) => target._tag === "RelayConnectionTarget");
  const environmentIds = new Set(removed.map((target) => target.environmentId));
  return {
    ...withoutConnectionCredentials(document, (id) => connectionIds.has(id)),
    profiles: document.profiles.filter((value) => !connectionIds.has(value.connectionId)),
    remoteDpopTokens: relayRemoved
      ? document.remoteDpopTokens.filter((value) => !environmentIds.has(value.environmentId))
      : document.remoteDpopTokens,
  };
}

export function catalogRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<PersistedConnectionTarget> {
  return document.targets.filter((target) => target.environmentId === environmentId);
}

export function reorderEnvironmentsInCatalog(
  document: ConnectionCatalogDocument,
  orderedEnvironmentIds: ReadonlyArray<EnvironmentId>,
): ConnectionCatalogDocument {
  const rank = new Map([...new Set(orderedEnvironmentIds)].map((id, index) => [id, index]));
  const position = (id: EnvironmentId) => rank.get(id) ?? rank.size;
  const targets = [...document.targets].sort(
    (left, right) => position(left.environmentId) - position(right.environmentId),
  );
  return targets.every((target, index) => target === document.targets[index])
    ? document
    : { ...document, targets };
}

/**
 * Records owned by a dropped route go with it; the environment keeps its
 * position in the catalog. An empty list leaves the environment's other records
 * in place; use `removeConnectionFromCatalog` to forget the environment.
 */
export function setRoutesInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const kept = new Set(routes.map(routeKey));
  const dropped = catalogRoutes(document, environmentId).filter(
    (target) => !kept.has(routeKey(target)),
  );
  const firstIndex = document.targets.findIndex((target) => target.environmentId === environmentId);
  const others = document.targets.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : document.targets.slice(0, firstIndex).filter((t) => t.environmentId !== environmentId)
          .length;
  const keptRouteIds = new Set(routes.map(connectionRouteId));
  const lastConnectedRoutes =
    document.lastConnectedRoutes === undefined
      ? undefined
      : document.lastConnectedRoutes.filter(
          (entry) => entry.environmentId !== environmentId || keptRouteIds.has(entry.routeId),
        );
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
    ...(lastConnectedRoutes === undefined ? {} : { lastConnectedRoutes }),
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const environmentId = registration.target.environmentId;
  const routed = setRoutesInCatalog(document, environmentId, routes);
  const next = { ...routed };
  for (const key of ["removedEnvironmentIds", "unlistedEnvironmentIds"] as const) {
    const ids = routed[key];
    if (ids?.includes(environmentId)) next[key] = ids.filter((id) => id !== environmentId);
  }

  switch (registration._tag) {
    case "RelayConnectionRegistration":
      return next;
    case "BearerConnectionRegistration":
    case "SshConnectionRegistration":
      return putConnectionCredentialInCatalog(
        putConnectionProfileInCatalog(next, registration.profile),
        registration.target.connectionId,
        registration.credential,
      );
  }
}

/** What is left of an environment's routes without T3 Connect. */
export function routesWithoutConnect(
  targets: ReadonlyArray<PersistedConnectionTarget>,
  profileOf: (connectionId: string) => ConnectionProfile | undefined,
): ReadonlyArray<PersistedConnectionTarget> {
  const kept = routesAfterRemoving(
    targets.map((target) => ({
      target,
      profile: Option.fromUndefinedOr(profileOf(routeKey(target))),
    })),
    RELAY_ROUTE_ID,
  );
  return targets.filter((target) => kept.some((route) => route.target === target));
}

/** Records the removal, so T3 Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: { readonly preservePin?: boolean; readonly connectOnly?: boolean },
): ConnectionCatalogDocument {
  if (options?.connectOnly === true) {
    const kept = routesWithoutConnect(catalogRoutes(document, environmentId), (connectionId) =>
      document.profiles.find((profile) => profile.connectionId === connectionId),
    );
    const next = setRoutesInCatalog(document, environmentId, kept);
    if (kept.length > 0) return next;
    const switchedOn = setConnectionEnabledInCatalog(next, environmentId, true);
    return {
      // Added again it is a new machine, neither switched off nor pinned.
      ...setConnectionPinnedInCatalog(switchedOn, environmentId, false),
      unlistedEnvironmentIds: [
        ...(next.unlistedEnvironmentIds ?? []).filter((id) => id !== environmentId),
        environmentId,
      ],
    };
  }
  const next = setRoutesInCatalog(document, environmentId, []);
  return {
    ...next,
    removedEnvironmentIds: [
      ...(next.removedEnvironmentIds ?? []).filter((id) => id !== environmentId),
      environmentId,
    ],
    remoteDpopTokens: removeCatalogValue(
      next.remoteDpopTokens,
      (value) => value.environmentId,
      environmentId,
    ),
    disabledEnvironmentIds: removeCatalogValue(
      next.disabledEnvironmentIds,
      (value) => value,
      environmentId,
    ),
    pinnedEnvironmentIds: options?.preservePin
      ? next.pinnedEnvironmentIds
      : removeCatalogValue(next.pinnedEnvironmentIds, (value) => value, environmentId),
    ...(next.githubRoutingPermissions === undefined
      ? {}
      : {
          githubRoutingPermissions: next.githubRoutingPermissions.filter(
            (permission) => permission.environmentId !== environmentId,
          ),
        }),
  };
}

export function setConnectionEnabledInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  enabled: boolean,
): ConnectionCatalogDocument {
  const registered = document.targets.some((target) => target.environmentId === environmentId);
  const without = removeCatalogValue(
    document.disabledEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    disabledEnvironmentIds: registered && !enabled ? [...without, environmentId] : without,
  };
}

export function forgetRemovedConnectionsInCatalog(
  document: ConnectionCatalogDocument,
): ConnectionCatalogDocument {
  const { removedEnvironmentIds: _removed, unlistedEnvironmentIds: _unlisted, ...rest } = document;
  return rest;
}

export function setConnectionPinnedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  pinned: boolean,
): ConnectionCatalogDocument {
  const alreadyPinned = document.pinnedEnvironmentIds.includes(environmentId);
  if (alreadyPinned === pinned) {
    return document;
  }
  const without = removeCatalogValue(
    document.pinnedEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    pinnedEnvironmentIds: pinned ? [...without, environmentId] : without,
  };
}

export function lastConnectedRoutesFromCatalog(
  document: ConnectionCatalogDocument,
): ReadonlyMap<EnvironmentId, string> {
  return new Map(
    (document.lastConnectedRoutes ?? []).map((entry) => [entry.environmentId, entry.routeId]),
  );
}

export function setLastConnectedRouteInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routeId: string | null,
): ConnectionCatalogDocument {
  const existing = document.lastConnectedRoutes ?? [];
  const current = existing.find((entry) => entry.environmentId === environmentId)?.routeId ?? null;
  if (current === routeId) return document;
  if (routeId === null) {
    return {
      ...document,
      lastConnectedRoutes: removeCatalogValue(
        existing,
        (value) => value.environmentId,
        environmentId,
      ),
    };
  }
  const hasRoute = document.targets.some(
    (target) => target.environmentId === environmentId && connectionRouteId(target) === routeId,
  );
  if (!hasRoute) return document;
  return {
    ...document,
    lastConnectedRoutes: replaceCatalogValue(existing, (value) => value.environmentId, {
      environmentId,
      routeId,
    }),
  };
}

export function markDpopTunnelFailedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  tunnelUrl: string,
): ConnectionCatalogDocument {
  return {
    ...document,
    remoteDpopTokens: document.remoteDpopTokens.map((token) =>
      token.environmentId === environmentId && token.endpoint.httpBaseUrl === tunnelUrl
        ? new TokenStore.RemoteDpopAccessToken({ ...token, tunnelFailed: true })
        : token,
    ),
  };
}

export function putRemoteDpopTokenInCatalog(
  document: ConnectionCatalogDocument,
  token: TokenStore.RemoteDpopAccessToken,
): ConnectionCatalogDocument {
  const registered = document.targets.some(
    (target) =>
      target._tag === "RelayConnectionTarget" && target.environmentId === token.environmentId,
  );
  if (!registered) {
    return document;
  }
  return {
    ...document,
    remoteDpopTokens: replaceCatalogValue(
      document.remoteDpopTokens,
      (value) => value.environmentId,
      token,
    ),
  };
}
