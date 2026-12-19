import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

import {
  BearerConnectionCredential,
  DpopConnectionCredential,
  type ConnectionRegistration,
  type ConnectionRoute,
  type ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import { connectionRouteId } from "../connection/routes.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: BearerConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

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
  const next =
    routed.removedEnvironmentIds?.includes(environmentId) === true
      ? {
          ...routed,
          removedEnvironmentIds: routed.removedEnvironmentIds.filter((id) => id !== environmentId),
        }
      : routed;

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

/** Records the removal, so T3 Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: { readonly preservePin?: boolean },
): ConnectionCatalogDocument {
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
  if ((document.removedEnvironmentIds ?? []).length === 0) return document;
  return { ...document, removedEnvironmentIds: [] };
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
