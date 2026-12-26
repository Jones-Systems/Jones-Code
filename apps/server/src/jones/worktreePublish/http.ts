import {
  MAX_WORKTREE_PUBLISH_WAIT_MS,
  WORKTREE_PUBLISH_OWNER_DECIDE_ROUTE,
  WORKTREE_PUBLISH_OWNER_POLICY_ROUTE,
  WORKTREE_PUBLISH_OWNER_RECLAIM_ROUTE,
  WORKTREE_PUBLISH_OWNER_REQUEST_ROUTE,
  WORKTREE_PUBLISH_OWNER_REQUESTS_ROUTE,
  WORKTREE_PUBLISH_PEER_CANCEL_ROUTE,
  WORKTREE_PUBLISH_PEER_RELEASE_ROUTE,
  WORKTREE_PUBLISH_PEER_REQUEST_ROUTE,
  WORKTREE_PUBLISH_PEER_REQUESTS_ROUTE,
  WorktreePublishOwnerDecideInput,
  WorktreePublishPeerReleaseInput,
  WorktreePublishPeerSubmitInput,
  WorktreePublishPolicyUpdateInput,
  WorktreePublishReclaimInput,
} from "@t3tools/contracts/jones/worktreePublish";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { isRemoteAdmissionOwner } from "../remoteAdmissionIntegration/owner.ts";
import {
  WorktreePublish,
  WorktreePublishError,
  type PeerPublishPrincipal,
} from "./WorktreePublishService.ts";

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const MAX_BODY_BYTES = ByteSize.bytes(16 * 1024);

const decodePeerSubmit = Schema.decodeUnknownEffect(WorktreePublishPeerSubmitInput);
const decodePeerRelease = Schema.decodeUnknownEffect(WorktreePublishPeerReleaseInput);
const decodeOwnerDecide = Schema.decodeUnknownEffect(WorktreePublishOwnerDecideInput);
const decodeOwnerPolicyUpdate = Schema.decodeUnknownEffect(WorktreePublishPolicyUpdateInput);
const decodeOwnerReclaim = Schema.decodeUnknownEffect(WorktreePublishReclaimInput);

function jsonError(status: number, code: string, message: string) {
  return HttpServerResponse.jsonUnsafe({ code, message }, { status, headers: NO_STORE_HEADERS });
}

function mapDomainError(error: WorktreePublishError) {
  const status =
    error.code === "denied"
      ? 403
      : error.code === "not_found"
        ? 404
        : error.code === "conflict"
          ? 409
          : error.code === "rate_limited"
            ? 429
            : error.code === "invalid_request"
              ? 400
              : error.code === "precondition_failed" || error.code === "git_failed"
                ? 422
                : 503;
  return jsonError(status, error.code, error.reason);
}

function parseQuery(request: HttpServerRequest.HttpServerRequest): URLSearchParams {
  try {
    return new URL(request.originalUrl, "http://127.0.0.1").searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function parseBoundedWaitMs(params: URLSearchParams): number {
  const raw = params.get("waitMs");
  if (raw === null) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_WORKTREE_PUBLISH_WAIT_MS, parsed);
}

function parseOptionalInt(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parsePathParam(
  request: HttpServerRequest.HttpServerRequest,
  indexFromEnd: number,
): string | null {
  try {
    const pathname = new URL(request.originalUrl, "http://127.0.0.1").pathname;
    const segments = pathname.split("/").filter(Boolean);
    const raw = segments[segments.length - 1 - indexFromEnd];
    if (!raw) return null;
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 && decoded.length <= 128 ? decoded : null;
  } catch {
    return null;
  }
}

const authenticatePeer = Effect.fn("WorktreePublishHttp.authenticatePeer")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return {
      ok: false as const,
      response: jsonError(
        403,
        "denied",
        "Worktree publish peer routes do not accept browser requests.",
      ),
    };
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const client = yield* Effect.option(auth.authenticateMcpClient(request));
  if (client._tag === "None") {
    return {
      ok: false as const,
      response: jsonError(401, "unauthorized", "A linked environment session is required."),
    };
  }
  if (!client.value.peerLink) {
    return {
      ok: false as const,
      response: jsonError(403, "denied", "A linked environment session is required."),
    };
  }
  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    client.value.access === "read-only"
  ) {
    return {
      ok: false as const,
      response: jsonError(403, "denied", "The linked environment grants read-only access."),
    };
  }
  const settings = yield* ServerSettings.ServerSettingsService;
  // Linked environments are always on unless a managed policy turns them off.
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return {
      ok: false as const,
      response: jsonError(403, "denied", "Linked environments is disabled on this environment."),
    };
  }
  const principal: PeerPublishPrincipal = {
    sessionId: client.value.sessionId,
    label: client.value.label ?? "Linked environment",
  };
  const extraHeaders: Record<string, string> = {
    ...NO_STORE_HEADERS,
    ...(client.value.linkExpiresAt === undefined
      ? {}
      : { [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(client.value.linkExpiresAt) }),
  };
  return { ok: true as const, principal, extraHeaders };
});

const authenticateOwner = Effect.fn("WorktreePublishHttp.authenticateOwner")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.option(auth.authenticateHttpRequest(request));
  if (session._tag === "None") {
    return {
      ok: false as const,
      response: jsonError(401, "unauthorized", "Owner authentication is required."),
    };
  }
  const principal = {
    ...session.value,
    scopes: new Set(session.value.scopes),
  };
  if (!isRemoteAdmissionOwner(principal)) {
    return {
      ok: false as const,
      response: jsonError(403, "owner_required", "Receiving owner access is required."),
    };
  }
  return { ok: true as const, principal };
});

const handlePeerSubmit = Effect.fn("WorktreePublishHttp.peerSubmit")(function* () {
  const peer = yield* authenticatePeer();
  if (!peer.ok) return peer.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodePeerSubmit),
    Effect.option,
  );
  if (input._tag === "None") {
    return jsonError(400, "invalid_request", "Invalid worktree publish request payload.");
  }
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.submitPeerRequest(peer.principal, input.value));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: peer.extraHeaders });
});

const handlePeerStatus = Effect.fn("WorktreePublishHttp.peerStatus")(function* () {
  const peer = yield* authenticatePeer();
  if (!peer.ok) return peer.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestId = parsePathParam(request, 0);
  if (requestId === null) {
    return jsonError(400, "invalid_request", "Missing publish requestId.");
  }
  const waitMs = parseBoundedWaitMs(parseQuery(request));
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.getPeerStatus(peer.principal, requestId, waitMs));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: peer.extraHeaders });
});

const handlePeerCancel = Effect.fn("WorktreePublishHttp.peerCancel")(function* () {
  const peer = yield* authenticatePeer();
  if (!peer.ok) return peer.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestId = parsePathParam(request, 1);
  if (requestId === null) {
    return jsonError(400, "invalid_request", "Missing publish requestId.");
  }
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.cancelPeerRequest(peer.principal, requestId));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: peer.extraHeaders });
});

const handlePeerRelease = Effect.fn("WorktreePublishHttp.peerRelease")(function* () {
  const peer = yield* authenticatePeer();
  if (!peer.ok) return peer.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestId = parsePathParam(request, 1);
  if (requestId === null) {
    return jsonError(400, "invalid_request", "Missing publish requestId.");
  }
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodePeerRelease),
    Effect.option,
  );
  if (input._tag === "None") {
    return jsonError(400, "invalid_request", "Invalid takeover release payload.");
  }
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(
    service.releasePeerTakeover(peer.principal, requestId, input.value),
  );
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: peer.extraHeaders });
});

const handleOwnerList = Effect.fn("WorktreePublishHttp.ownerList")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const params = parseQuery(request);
  const afterRevision = parseOptionalInt(params, "afterRevision");
  const waitMs = parseBoundedWaitMs(params);
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(
    service.listOwnerRequests({
      ...(afterRevision === undefined ? {} : { afterRevision }),
      ...(waitMs > 0 ? { waitMs } : {}),
    }),
  );
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

const handleOwnerGet = Effect.fn("WorktreePublishHttp.ownerGet")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestId = parsePathParam(request, 0);
  if (requestId === null) {
    return jsonError(400, "invalid_request", "Missing publish requestId.");
  }
  const refresh = parseQuery(request).get("refresh") === "1";
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.getOwnerRequest(requestId, { refresh }));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

const handleOwnerDecide = Effect.fn("WorktreePublishHttp.ownerDecide")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestId = parsePathParam(request, 1);
  if (requestId === null) {
    return jsonError(400, "invalid_request", "Missing publish requestId.");
  }
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeOwnerDecide),
    Effect.option,
  );
  if (input._tag === "None") {
    return jsonError(400, "invalid_request", "Invalid owner decision payload.");
  }
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.decideOwnerRequest(requestId, input.value));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

const handleOwnerGetPolicy = Effect.fn("WorktreePublishHttp.ownerGetPolicy")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.getOwnerPolicy());
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

const handleOwnerUpdatePolicy = Effect.fn("WorktreePublishHttp.ownerUpdatePolicy")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeOwnerPolicyUpdate),
    Effect.option,
  );
  if (input._tag === "None") {
    return jsonError(400, "invalid_request", "Invalid policy update payload.");
  }
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(service.updateOwnerPolicy(input.value));
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

const handleOwnerReclaim = Effect.fn("WorktreePublishHttp.ownerReclaim")(function* () {
  const owner = yield* authenticateOwner();
  if (!owner.ok) return owner.response;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const fenceId = parsePathParam(request, 1);
  if (fenceId === null) {
    return jsonError(400, "invalid_request", "Missing takeover fenceId.");
  }
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_BYTES),
    Effect.flatMap(decodeOwnerReclaim),
    Effect.option,
  );
  const service = yield* WorktreePublish;
  const result = yield* Effect.result(
    service.reclaimOwnerTakeover(fenceId, input._tag === "Some" ? input.value : {}),
  );
  if (result._tag === "Failure") return mapDomainError(result.failure);
  return HttpServerResponse.jsonUnsafe(result.success, { status: 200, headers: NO_STORE_HEADERS });
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<
      EnvironmentAuth.EnvironmentAuth | ServerSettings.ServerSettingsService | WorktreePublish
    >();

    // Peer routes
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_PEER_REQUESTS_ROUTE,
      handlePeerSubmit().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "GET",
      WORKTREE_PUBLISH_PEER_REQUEST_ROUTE,
      handlePeerStatus().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_PEER_CANCEL_ROUTE,
      handlePeerCancel().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_PEER_RELEASE_ROUTE,
      handlePeerRelease().pipe(Effect.provideContext(services)),
    );

    // Owner routes
    yield* router.add(
      "GET",
      WORKTREE_PUBLISH_OWNER_REQUESTS_ROUTE,
      handleOwnerList().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "GET",
      WORKTREE_PUBLISH_OWNER_REQUEST_ROUTE,
      handleOwnerGet().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_OWNER_DECIDE_ROUTE,
      handleOwnerDecide().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "GET",
      WORKTREE_PUBLISH_OWNER_POLICY_ROUTE,
      handleOwnerGetPolicy().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_OWNER_POLICY_ROUTE,
      handleOwnerUpdatePolicy().pipe(Effect.provideContext(services)),
    );
    yield* router.add(
      "POST",
      WORKTREE_PUBLISH_OWNER_RECLAIM_ROUTE,
      handleOwnerReclaim().pipe(Effect.provideContext(services)),
    );
  }),
);
