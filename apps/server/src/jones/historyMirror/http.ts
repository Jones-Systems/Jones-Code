import { HISTORY_MIRROR_LIMITS } from "@t3tools/contracts/jones/historyMirror";
import {
  HISTORY_MIRROR_INVENTORY_ROUTE,
  HISTORY_MIRROR_QUERY_ROUTE,
  HISTORY_MIRROR_READER_TICKET_ROUTE,
  HISTORY_MIRROR_SYNC_ROUTE,
  HistoryMirrorInventoryRequest,
  HistoryMirrorQueryRequest,
  type HistoryMirrorRefusal,
  HistoryMirrorReaderTicketRequest,
  HistoryMirrorSyncRequest,
  THREAD_HISTORY_MIRROR_VERSION,
} from "@t3tools/contracts/jones/historyMirror";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeHistoryMirrorControl } from "./controlStore.ts";
import * as HistoryMirror from "./HistoryMirror.ts";
import { makeSourceExport } from "./sourceExport.ts";
import { encodeKey, KEY_BYTES, signTicket, SOURCE_EPOCH_NAME, sourceKeyName } from "./tickets.ts";

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number, code: HistoryMirrorRefusal["code"], message: string) =>
  HttpServerResponse.jsonUnsafe({ code, message }, { status, headers });

type Client = EnvironmentAuth.McpClientSession;

const respond = (client: Client, body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, {
    status: 200,
    headers: {
      ...headers,
      ...(client.linkExpiresAt === undefined
        ? {}
        : { [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(client.linkExpiresAt) }),
    },
  });

/** The same boundary as workspace snapshots: a linked environment's session, links on, no browser. */
const authenticate = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined)
    return refuse(403, "not_peer_link", "History mirror routes do not accept browser requests.");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const client = yield* Effect.option(auth.authenticateMcpClient(request));
  if (client._tag === "None")
    return refuse(401, "unauthenticated", "A linked environment session is required.");
  if (!client.value.peerLink)
    return refuse(403, "not_peer_link", "A linked environment session is required.");
  const settings = yield* ServerSettings.ServerSettingsService;
  const enabled = yield* settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  if (!enabled) return refuse(403, "links_disabled", "Linked environments is disabled here.");
  return client.value;
});

const readInput = Effect.fn("HistoryMirrorHttp.readInput")(function* <A>(
  schema: Schema.Decoder<A>,
  maxBytes = 64 * 1024,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.option,
  );
});

const isResponse = (value: unknown): value is HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.isHttpServerResponse(value);

const serverFailure = refuse(500, "mirror_unavailable", "The history mirror is unavailable.");

/** Source: a page of history for a mirror this environment granted. */
const serveSync = Effect.gen(function* () {
  const client = yield* authenticate;
  if (isResponse(client)) return client;
  const input = yield* readInput(HistoryMirrorSyncRequest);
  if (input._tag === "None") return refuse(400, "invalid_request", "The sync request is invalid.");
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const control = makeHistoryMirrorControl(sql);
  const grant = yield* control.activeGrant(client.sessionId);
  if (grant === null)
    return refuse(403, "session_revoked", "This link's session is no longer active.");
  if (!grant.allowMirrorSync)
    return refuse(403, "grant_disabled", "This environment does not allow mirroring its history.");
  const keyId = sourceKeyName(client.sessionId);
  if (!(yield* control.bindMirror(client.sessionId, input.value.mirrorEnvironmentId, keyId)))
    return refuse(409, "conflict", "This link is bound to a different mirror environment.");
  const key = yield* secrets.getOrCreateRandom(keyId, KEY_BYTES);
  const epoch = Buffer.from(yield* secrets.getOrCreateRandom(SOURCE_EPOCH_NAME, 16)).toString(
    "hex",
  );
  const generatedAt = DateTime.formatIso(yield* DateTime.now);
  const exporter = makeSourceExport(sql);
  const request = input.value;
  const since = request.mode === "delta" ? request.since : null;
  const page = yield* exporter.page({
    excludedProjectIds: grant.excludedProjectIds,
    cursor: request.cursor,
    since,
    threadIds: request.threadIds,
    limit: request.limit ?? HISTORY_MIRROR_LIMITS.threadsPerPage,
  });
  const deletedThreadIds =
    request.threadIds === undefined && request.cursor === null
      ? yield* exporter.tombstones(since)
      : [];
  const readerPolicies = yield* control.readerPolicies();
  // The grant may have changed while the page was read: answer only under the current one.
  const after = yield* control.activeGrant(client.sessionId);
  if (after === null || !after.allowMirrorSync || after.revision !== grant.revision)
    return refuse(409, "conflict", "The mirror grant changed during the sync; retry.");
  return respond(client, {
    version: THREAD_HISTORY_MIRROR_VERSION,
    sourceEnvironmentId: yield* environment.getEnvironmentId,
    sourceEpoch: epoch,
    grantRevision: grant.revision,
    excludedProjectIds: grant.excludedProjectIds,
    offlineRetentionDays: grant.offlineRetentionDays,
    generatedAt,
    projects: page.projects,
    threads: page.threads,
    deletedThreadIds,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    readerPolicies,
    mirrorKey: encodeKey(key),
  });
}).pipe(Effect.orElseSucceed(() => serverFailure));

/** Source: the thread ids a mirror may hold, so it can purge what was deleted or excluded. */
const serveInventory = Effect.gen(function* () {
  const client = yield* authenticate;
  if (isResponse(client)) return client;
  const input = yield* readInput(HistoryMirrorInventoryRequest);
  if (input._tag === "None")
    return refuse(400, "invalid_request", "The inventory request is invalid.");
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const control = makeHistoryMirrorControl(sql);
  const grant = yield* control.activeGrant(client.sessionId);
  if (grant === null)
    return refuse(403, "session_revoked", "This link's session is no longer active.");
  if (!grant.allowMirrorSync)
    return refuse(403, "grant_disabled", "This environment does not allow mirroring its history.");
  const epoch = Buffer.from(yield* secrets.getOrCreateRandom(SOURCE_EPOCH_NAME, 16)).toString(
    "hex",
  );
  const page = yield* makeSourceExport(sql).inventory({
    excludedProjectIds: grant.excludedProjectIds,
    after: input.value.after,
    limit: input.value.limit ?? HISTORY_MIRROR_LIMITS.inventoryPerPage,
  });
  return respond(client, {
    sourceEpoch: epoch,
    grantRevision: grant.revision,
    entries: page.entries,
    digest: page.digest,
    nextAfter: page.nextAfter,
    hasMore: page.hasMore,
  });
}).pipe(Effect.orElseSucceed(() => serverFailure));

/** Source: a signed, read-only ticket a third peer presents to one of this source's mirrors. */
const serveReaderTicket = Effect.gen(function* () {
  const client = yield* authenticate;
  if (isResponse(client)) return client;
  const input = yield* readInput(HistoryMirrorReaderTicketRequest, 8192);
  if (input._tag === "None")
    return refuse(400, "invalid_request", "The reader ticket request is invalid.");
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const control = makeHistoryMirrorControl(sql);
  const reader = yield* control.activeGrant(client.sessionId);
  if (reader === null)
    return refuse(403, "session_revoked", "This link's session is no longer active.");
  if (!reader.allowOfflineMirrorRead)
    return refuse(403, "grant_disabled", "This environment does not allow offline mirror reads.");
  const mirror = yield* control.mirrorGrantFor(input.value.mirrorEnvironmentId);
  if (mirror === null)
    return refuse(404, "mirror_unavailable", "That environment does not mirror this one.");
  const key = yield* secrets.get(mirror.keyId ?? sourceKeyName(mirror.sessionId));
  if (key._tag === "None")
    return refuse(404, "mirror_unavailable", "That mirror has not synced yet.");
  const now = yield* DateTime.now;
  const maxExpiry = DateTime.add(now, { seconds: HISTORY_MIRROR_LIMITS.ticketMaxSeconds });
  const sessionExpiry = DateTime.make(reader.sessionExpiresAt);
  const expiresAt =
    sessionExpiry._tag === "Some" && DateTime.isLessThan(sessionExpiry.value, maxExpiry)
      ? sessionExpiry.value
      : maxExpiry;
  const sourceEnvironmentId = yield* environment.getEnvironmentId;
  const ticket = signTicket(key.value, {
    v: 1,
    sourceEnvironmentId,
    mirrorEnvironmentId: input.value.mirrorEnvironmentId,
    readerSessionId: reader.sessionId,
    grantRevision: reader.revision,
    excludedProjectIds: [...reader.excludedProjectIds],
    issuedAt: DateTime.formatIso(now),
    expiresAt: DateTime.formatIso(expiresAt),
  });
  return respond(client, {
    ticket,
    sourceEnvironmentId,
    mirrorEnvironmentId: input.value.mirrorEnvironmentId,
    expiresAt: DateTime.formatIso(expiresAt),
  });
}).pipe(Effect.orElseSucceed(() => serverFailure));

/** Mirror: read-only list, search or read for a third peer holding a source-signed ticket. */
const serveQuery = Effect.gen(function* () {
  const client = yield* authenticate;
  if (isResponse(client)) return client;
  const input = yield* readInput(HistoryMirrorQueryRequest);
  if (input._tag === "None") return refuse(400, "invalid_request", "The query is invalid.");
  const mirror = yield* HistoryMirror.HistoryMirror;
  const answer = yield* Effect.result(
    mirror.serveQuery(input.value.sourceEnvironmentId, input.value.ticket, input.value.operation),
  );
  if (answer._tag === "Failure")
    return refuse(answer.failure.status, answer.failure.code, answer.failure.message);
  return respond(client, answer.success);
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<
      | EnvironmentAuth.EnvironmentAuth
      | ServerEnvironment.ServerEnvironment
      | ServerSettings.ServerSettingsService
      | ServerSecretStore.ServerSecretStore
      | SqlClient.SqlClient
      | HistoryMirror.HistoryMirror
    >();
    yield* router.add(
      "POST",
      HISTORY_MIRROR_SYNC_ROUTE,
      Effect.provideContext(serveSync, services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_INVENTORY_ROUTE,
      Effect.provideContext(serveInventory, services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_READER_TICKET_ROUTE,
      Effect.provideContext(serveReaderTicket, services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_QUERY_ROUTE,
      Effect.provideContext(serveQuery, services),
    );
  }),
);
