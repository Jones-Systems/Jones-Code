import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WORKTREE_PUBLISH_PEER_BASE,
  WORKTREE_PUBLISH_VERSION,
  WorktreePublishPeerReleaseInput,
  WorktreePublishPeerReleaseResult,
  WorktreePublishPeerStatus,
  WorktreePublishPeerSubmitInput,
  type WorktreePublishCancelMcpInput,
  type WorktreePublishRequestMcpInput,
  type WorktreePublishStatusMcpInput,
  type WorktreeTakeoverReleaseMcpInput,
} from "@t3tools/contracts/jones/worktreePublish";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../mcp/threadAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import {
  LINK_EXPIRES_AT_HEADER,
  McpInvocationContext,
  type McpInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const notFound = (message: string) =>
  new OrchestratorMcpFailure({ code: "thread_not_found", message });
const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const encodeSubmit = Schema.encodeSync(Schema.fromJsonString(WorktreePublishPeerSubmitInput));
const encodeRelease = Schema.encodeSync(Schema.fromJsonString(WorktreePublishPeerReleaseInput));
const decodeStatus = Schema.decodeUnknownEffect(WorktreePublishPeerStatus);
const decodeReleaseResult = Schema.decodeUnknownEffect(WorktreePublishPeerReleaseResult);
const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    message: Schema.String,
  }),
);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);

export class WorktreePublishClient extends Context.Service<
  WorktreePublishClient,
  {
    readonly requestPublish: (
      scope: McpInvocationScope,
      input: WorktreePublishRequestMcpInput,
    ) => Effect.Effect<WorktreePublishPeerStatus, OrchestratorMcpFailure>;
    readonly getStatus: (
      scope: McpInvocationScope,
      input: WorktreePublishStatusMcpInput,
    ) => Effect.Effect<WorktreePublishPeerStatus, OrchestratorMcpFailure>;
    readonly cancel: (
      scope: McpInvocationScope,
      input: WorktreePublishCancelMcpInput,
    ) => Effect.Effect<WorktreePublishPeerStatus, OrchestratorMcpFailure>;
    readonly releaseTakeover: (
      scope: McpInvocationScope,
      input: WorktreeTakeoverReleaseMcpInput,
    ) => Effect.Effect<WorktreePublishPeerReleaseResult, OrchestratorMcpFailure>;
  }
>()("t3/jones/worktreePublish/WorktreePublishClient") {}

const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const http = yield* Effect.serviceOption(HttpClient.HttpClient);

  const resolvePeer = Effect.fn("WorktreePublishClient.resolvePeer")(function* (
    scope: McpInvocationScope,
    sourceEnvironmentId: EnvironmentId,
    method: "GET" | "POST",
  ) {
    if (method === "POST" && scope.client?.access === "read-only") {
      return yield* denied("This MCP client has read-only access.");
    }
    const caller = yield* readCaller().pipe(
      Effect.provideService(McpInvocationContext, scope),
      Effect.provideService(Threads.ThreadManagementService, threads),
    );
    yield* assertNotLinked(caller, "use this environment's links");
    yield* assertLiveCaller(caller);
    if (links._tag === "None" || http._tag === "None") {
      return yield* unavailable("Linked environment transport is unavailable.");
    }
    if (sourceEnvironmentId === scope.environmentId) {
      return yield* invalid(
        "Choose a linked source environment different from the current environment.",
      );
    }
    if (scope.client?.linked === true) {
      return yield* denied(
        "Cross-environment worktree publish requests cannot be relayed through another linked environment.",
      );
    }
    if (scope.linkedEnvironments === false || !(yield* links.value.enabled)) {
      return yield* denied("Linked environments is disabled on this environment.");
    }
    const link = yield* links.value
      .resolve(sourceEnvironmentId, { recordLinkMetadata: false })
      .pipe(Effect.mapError(() => invalid("The linked source environment could not be verified.")));
    if (method === "POST" && link.link.access === "read-only") {
      return yield* denied("The linked environment grants read-only access.");
    }
    if (link.capabilities.worktreePublishVersion !== WORKTREE_PUBLISH_VERSION) {
      return yield* invalid(
        "The linked source environment does not advertise cross-environment worktree publish support.",
      );
    }
    return { link, peerLinks: links.value, httpClient: http.value };
  });

  const executePeerJson = Effect.fn("WorktreePublishClient.executePeerJson")(function* <A>(input: {
    readonly scope: McpInvocationScope;
    readonly sourceEnvironmentId: EnvironmentId;
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly bodyJson?: string;
    readonly decode: (raw: unknown) => Effect.Effect<A, Schema.SchemaError>;
    readonly timeoutMs: number;
  }): Effect.fn.Return<A, OrchestratorMcpFailure> {
    const { link, peerLinks, httpClient } = yield* resolvePeer(
      input.scope,
      input.sourceEnvironmentId,
      input.method,
    );
    const url = link.url + input.path;
    const baseReq = (
      input.method === "GET" ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(
      HttpClientRequest.setHeaders({
        authorization: "Bearer " + link.token,
        accept: "application/json",
      }),
    );
    const req =
      input.bodyJson === undefined
        ? baseReq
        : baseReq.pipe(
            HttpClientRequest.setBody(HttpBody.text(input.bodyJson, "application/json")),
          );

    const outcome = yield* httpClient.execute(req).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          const parsedBody = yield* response.json.pipe(Effect.orElseSucceed(() => null));
          const expiryHeader = response.headers[LINK_EXPIRES_AT_HEADER];
          if (response.status >= 200 && response.status < 300) {
            const decoded = yield* input
              .decode(parsedBody)
              .pipe(
                Effect.mapError(() => unavailable("Invalid response from linked environment.")),
              );
            return { decoded, expiryHeader };
          }
          const errInfo = decodeErrorBody(parsedBody);
          const rawMessage =
            errInfo._tag === "Some" &&
            errInfo.value.message.length <= 512 &&
            !/[\p{Cc}\p{Cf}]/u.test(errInfo.value.message)
              ? errInfo.value.message
              : "The linked environment rejected the worktree publish request.";
          if (response.status === 401 || response.status === 403) {
            return yield* denied(rawMessage);
          }
          if (response.status === 404) {
            return yield* notFound(rawMessage);
          }
          if (
            response.status === 400 ||
            response.status === 409 ||
            response.status === 422 ||
            response.status === 429
          ) {
            return yield* invalid(rawMessage);
          }
          return yield* unavailable(rawMessage);
        }),
      ),
      Effect.mapError((cause) =>
        isMcpFailure(cause)
          ? cause
          : unavailable("Could not reach the linked environment for worktree publishing."),
      ),
      Effect.timeoutOrElse({
        duration: `${input.timeoutMs} millis`,
        orElse: () => Effect.fail(unavailable("Timed out waiting for linked environment.")),
      }),
    );

    const parsedExpiry =
      outcome.expiryHeader === undefined ? null : DateTime.make(outcome.expiryHeader);
    if (parsedExpiry?._tag === "Some") {
      yield* peerLinks.recordExpiry(input.sourceEnvironmentId, link.generation, parsedExpiry.value);
    }
    return outcome.decoded;
  });

  const requestPublish: WorktreePublishClient["Service"]["requestPublish"] = Effect.fn(
    "WorktreePublishClient.requestPublish",
  )(function* (scope, input) {
    const submitPayload: WorktreePublishPeerSubmitInput = {
      threadId: input.threadId,
      ...(input.checkoutId === undefined ? {} : { checkoutId: input.checkoutId }),
      intent: input.intent ?? "snapshot",
      content: input.content ?? "commits",
      ...(input.suggestedUntrackedPaths === undefined
        ? {}
        : { suggestedUntrackedPaths: input.suggestedUntrackedPaths }),
      reason: input.reason,
      requesterEnvironmentId: scope.environmentId,
      ...(scope.thread === undefined ? {} : { requesterThreadId: scope.thread.threadId }),
      clientRequestId: input.clientRequestId,
    };
    const submitted = yield* executePeerJson({
      scope,
      sourceEnvironmentId: input.sourceEnvironmentId,
      method: "POST",
      path: `${WORKTREE_PUBLISH_PEER_BASE}/requests`,
      bodyJson: encodeSubmit(submitPayload),
      decode: decodeStatus,
      timeoutMs: 65_000,
    });
    if (
      (submitted.status === "pending" || submitted.status === "executing") &&
      input.waitMs !== undefined &&
      input.waitMs > 0
    ) {
      return yield* getStatus(scope, {
        sourceEnvironmentId: input.sourceEnvironmentId,
        requestId: submitted.requestId,
        waitMs: input.waitMs,
      });
    }
    return submitted;
  });

  const getStatus: WorktreePublishClient["Service"]["getStatus"] = Effect.fn(
    "WorktreePublishClient.getStatus",
  )(function* (scope, input) {
    const query =
      input.waitMs !== undefined && input.waitMs > 0 ? `?waitMs=${Math.floor(input.waitMs)}` : "";
    return yield* executePeerJson({
      scope,
      sourceEnvironmentId: input.sourceEnvironmentId,
      method: "GET",
      path: `${WORKTREE_PUBLISH_PEER_BASE}/requests/${encodeURIComponent(input.requestId)}${query}`,
      decode: decodeStatus,
      timeoutMs: (input.waitMs ?? 0) + 15_000,
    });
  });

  const cancel: WorktreePublishClient["Service"]["cancel"] = Effect.fn(
    "WorktreePublishClient.cancel",
  )(function* (scope, input) {
    return yield* executePeerJson({
      scope,
      sourceEnvironmentId: input.sourceEnvironmentId,
      method: "POST",
      path: `${WORKTREE_PUBLISH_PEER_BASE}/requests/${encodeURIComponent(input.requestId)}/cancel`,
      decode: decodeStatus,
      timeoutMs: 15_000,
    });
  });

  const releaseTakeover: WorktreePublishClient["Service"]["releaseTakeover"] = Effect.fn(
    "WorktreePublishClient.releaseTakeover",
  )(function* (scope, input) {
    return yield* executePeerJson({
      scope,
      sourceEnvironmentId: input.sourceEnvironmentId,
      method: "POST",
      path: `${WORKTREE_PUBLISH_PEER_BASE}/takeovers/${encodeURIComponent(input.requestId)}/release`,
      bodyJson: encodeRelease({
        releaseSha: input.releaseSha,
        ...(input.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: input.expectedGeneration }),
      }),
      decode: decodeReleaseResult,
      timeoutMs: 15_000,
    });
  });

  return WorktreePublishClient.of({
    requestPublish,
    getStatus,
    cancel,
    releaseTakeover,
  });
});

export const layer = Layer.effect(WorktreePublishClient, make);
