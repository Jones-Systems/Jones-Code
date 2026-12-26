import {
  HISTORY_MIRROR_LIMITS,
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
import { findSqliteReaderAdmissionFailure } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Config from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { type HistoryMirrorControl, makeHistoryMirrorControl } from "./controlStore.ts";
import * as HistoryMirror from "./HistoryMirror.ts";
import { makeSourceExport, type SourceExport } from "./sourceExport.ts";
import { recordSyncLine } from "./syncLog.ts";
import { encodeKey, KEY_BYTES, signTicket, SOURCE_EPOCH_NAME, sourceKeyName } from "./tickets.ts";

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number, code: HistoryMirrorRefusal["code"], message: string) =>
  HttpServerResponse.jsonUnsafe({ code, message }, { status, headers });
/**
 * Transient: the source is healthy but busy. Never 401/403, which make a mirror purge its replica;
 * the mirror records an error and retries on its next poll.
 */
const refuseBusy = (message: string) =>
  HttpServerResponse.jsonUnsafe(
    { code: "mirror_unavailable", message },
    { status: 503, headers: { ...headers, "retry-after": "15" } },
  );

type Client = EnvironmentAuth.McpClientSession;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const respond = (client: Client, body: unknown) => respondJson(client, encodeJson(body));
const respondJson = (client: Client, json: string) =>
  HttpServerResponse.text(json, {
    status: 200,
    contentType: "application/json",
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
  const client = yield* Effect.result(auth.authenticateMcpClient(request));
  if (client._tag === "Failure") {
    const failure = client.failure;
    // Only a rejected credential is a 401. An internal failure must never look like a revoked
    // session, because a mirror purges its replica on 401/403.
    if (EnvironmentAuth.isServerAuthCredentialError(failure))
      return refuse(401, "unauthenticated", "A linked environment session is required.");
    const admission = findSqliteReaderAdmissionFailure(failure);
    if (admission !== undefined) {
      yield* Effect.logWarning("History mirror authentication found the database busy", {
        reason: admission.reason,
      });
      return refuseBusy("The history mirror is temporarily busy; retry.");
    }
    yield* Effect.logWarning("History mirror authentication failed", { error: failure._tag });
    return serverFailure;
  }
  if (!client.success.peerLink)
    return refuse(403, "not_peer_link", "A linked environment session is required.");
  const settings = yield* ServerSettings.ServerSettingsService;
  // Linked environments are always on unless a managed policy turns them off.
  if (settings.managedPolicy?.limits?.linkedEnvironments === false)
    return refuse(403, "links_disabled", "Linked environments is disabled here.");
  return client.success;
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

/** Maps an unexpected failure: reader admission is transient (503), anything else a 500. */
const answerFailure = (route: string) => (error: unknown) => {
  const admission = findSqliteReaderAdmissionFailure(error);
  return admission !== undefined
    ? Effect.logWarning("History mirror request found the database busy", {
        route,
        reason: admission.reason,
      }).pipe(Effect.as(refuseBusy("The history mirror is temporarily busy; retry.")))
    : Effect.logWarning("History mirror request failed", { route, error }).pipe(
        Effect.as(serverFailure),
      );
};

/** Built once per route layer: table presence caches and the export gate are shared. */
interface MirrorRoutes {
  readonly control: HistoryMirrorControl;
  readonly exporter: SourceExport;
  readonly exportGate: Semaphore.Semaphore;
}

const exportBusy = () => refuseBusy("Another history mirror export is already in progress; retry.");

/** Source: a page of history for a mirror this environment granted. */
const serveSync = Effect.fn("HistoryMirrorHttp.serveSync")(
  function* ({ control, exporter, exportGate }: MirrorRoutes) {
    const client = yield* authenticate;
    if (isResponse(client)) return client;
    const input = yield* readInput(HistoryMirrorSyncRequest);
    if (input._tag === "None")
      return refuse(400, "invalid_request", "The sync request is invalid.");
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const grant = yield* control.activeGrant(client.sessionId);
    if (grant === null)
      return refuse(403, "session_revoked", "This link's session is no longer active.");
    if (!grant.allowMirrorSync)
      return refuse(
        403,
        "grant_disabled",
        "This environment does not allow mirroring its history.",
      );
    const request = input.value;
    const admitted = yield* exportGate.withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const keyId = sourceKeyName(client.sessionId);
        if (
          !(yield* control.bindMirror(client.sessionId, request.mirrorEnvironmentId, keyId, grant))
        )
          return refuse(409, "conflict", "This link is bound to a different mirror environment.");
        const key = yield* secrets.getOrCreateRandom(keyId, KEY_BYTES);
        const epoch = Buffer.from(yield* secrets.getOrCreateRandom(SOURCE_EPOCH_NAME, 16)).toString(
          "hex",
        );
        const generatedAt = DateTime.formatIso(yield* DateTime.now);
        const since = request.mode === "delta" ? request.since : null;
        const page = yield* exporter.page({
          excludedProjectIds: grant.excludedProjectIds,
          cursor: request.cursor,
          since,
          threadIds: request.threadIds,
          limit: request.limit ?? HISTORY_MIRROR_LIMITS.threadsPerPage,
          acceptsThreadDeltas: request.acceptsThreadDeltas,
          pageBytes: request.pageBytes,
        });
        const deletedThreadIds =
          request.threadIds === undefined && request.cursor === null
            ? yield* exporter.tombstones(since)
            : [];
        const readerPolicies = yield* control.readerPolicies();
        // The grant may have changed while the page was read: answer only under the current one.
        const after = yield* control.activeGrant(client.sessionId);
        if (
          after === null ||
          !after.allowMirrorSync ||
          after.revision !== grant.revision ||
          after.mirrorEnvironmentId !== request.mirrorEnvironmentId ||
          after.keyId !== keyId
        )
          return refuse(409, "conflict", "The mirror grant changed during the sync; retry.");
        const { selectMs, exportMs, messagesSent, messagesInWindow } = page.stats;
        const body = {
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
          ...(request.acceptsThreadDeltas === true
            ? { threadDeltas: page.threadDeltas, sourceTimings: { selectMs, exportMs } }
            : {}),
        };
        const serializing = performance.now();
        const json = encodeJson(body);
        const serializeMs = performance.now() - serializing;
        const { serverTracePath } = yield* Config.ServerConfig;
        yield* recordSyncLine(serverTracePath, {
          role: "source",
          mirror: request.mirrorEnvironmentId,
          mode: request.threadIds === undefined ? request.mode : "refetch",
          selectMs: Math.round(selectMs * 10) / 10,
          exportMs: Math.round(exportMs * 10) / 10,
          serializeMs: Math.round(serializeMs * 10) / 10,
          bytes: Buffer.byteLength(json, "utf8"),
          threads: page.threads.length,
          threadDeltas: page.threadDeltas.length,
          messagesSent,
          messagesInWindow,
          hasMore: page.hasMore,
        });
        return respondJson(client, json);
      }),
    );
    return Option.isNone(admitted) ? exportBusy() : admitted.value;
  },
  backgroundRead,
  Effect.catch(answerFailure("sync")),
);

/** Source: the thread ids a mirror may hold, so it can purge what was deleted or excluded. */
const serveInventory = Effect.fn("HistoryMirrorHttp.serveInventory")(
  function* ({ control, exporter, exportGate }: MirrorRoutes) {
    const client = yield* authenticate;
    if (isResponse(client)) return client;
    const input = yield* readInput(HistoryMirrorInventoryRequest);
    if (input._tag === "None")
      return refuse(400, "invalid_request", "The inventory request is invalid.");
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const grant = yield* control.activeGrant(client.sessionId);
    if (grant === null)
      return refuse(403, "session_revoked", "This link's session is no longer active.");
    if (!grant.allowMirrorSync)
      return refuse(
        403,
        "grant_disabled",
        "This environment does not allow mirroring its history.",
      );
    const mirrorEnvironmentId = input.value.mirrorEnvironmentId;
    if (grant.mirrorEnvironmentId !== null && grant.mirrorEnvironmentId !== mirrorEnvironmentId)
      return refuse(409, "conflict", "This link is bound to a different mirror environment.");
    const admitted = yield* exportGate.withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const epoch = Buffer.from(yield* secrets.getOrCreateRandom(SOURCE_EPOCH_NAME, 16)).toString(
          "hex",
        );
        const page = yield* exporter.inventory({
          excludedProjectIds: grant.excludedProjectIds,
          after: input.value.after,
          limit: input.value.limit ?? HISTORY_MIRROR_LIMITS.inventoryPerPage,
        });
        // An inventory read under a revoked or changed grant could purge or keep the wrong set.
        const after = yield* control.activeGrant(client.sessionId);
        if (
          after === null ||
          !after.allowMirrorSync ||
          after.revision !== grant.revision ||
          (after.mirrorEnvironmentId !== null && after.mirrorEnvironmentId !== mirrorEnvironmentId)
        )
          return refuse(409, "conflict", "The mirror grant changed during the inventory; retry.");
        return respond(client, {
          sourceEpoch: epoch,
          grantRevision: grant.revision,
          entries: page.entries,
          digest: page.digest,
          nextAfter: page.nextAfter,
          hasMore: page.hasMore,
        });
      }),
    );
    return Option.isNone(admitted) ? exportBusy() : admitted.value;
  },
  backgroundRead,
  Effect.catch(answerFailure("inventory")),
);

/** Source: a signed, read-only ticket a third peer presents to one of this source's mirrors. */
const serveReaderTicket = Effect.fn("HistoryMirrorHttp.serveReaderTicket")(
  function* ({ control }: MirrorRoutes) {
    const client = yield* authenticate;
    if (isResponse(client)) return client;
    const input = yield* readInput(HistoryMirrorReaderTicketRequest, 8192);
    if (input._tag === "None")
      return refuse(400, "invalid_request", "The reader ticket request is invalid.");
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const environment = yield* ServerEnvironment.ServerEnvironment;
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
  },
  Effect.catch(answerFailure("reader-ticket")),
);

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
      | Config.ServerConfig
      | EnvironmentAuth.EnvironmentAuth
      | ServerEnvironment.ServerEnvironment
      | ServerSettings.ServerSettingsService
      | ServerSecretStore.ServerSecretStore
      | SqlClient.SqlClient
      | HistoryMirror.HistoryMirror
    >();
    const sql = yield* SqlClient.SqlClient;
    // One export at a time: a second sync or inventory answers 503 instead of queueing reads.
    const routes: MirrorRoutes = {
      control: makeHistoryMirrorControl(sql),
      exporter: makeSourceExport(sql),
      exportGate: yield* Semaphore.make(1),
    };
    yield* router.add(
      "POST",
      HISTORY_MIRROR_SYNC_ROUTE,
      Effect.provideContext(serveSync(routes), services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_INVENTORY_ROUTE,
      Effect.provideContext(serveInventory(routes), services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_READER_TICKET_ROUTE,
      Effect.provideContext(serveReaderTicket(routes), services),
    );
    yield* router.add(
      "POST",
      HISTORY_MIRROR_QUERY_ROUTE,
      Effect.provideContext(serveQuery, services),
    );
  }),
);
