import {
  WORKTREE_PUBLISH_OWNER_BASE,
  WorktreePublishOwnerDecideResult,
  WorktreePublishOwnerItem,
  WorktreePublishOwnerListResult,
  WorktreePublishPolicySnapshot,
  WorktreePublishReclaimResult,
  type WorktreePublishOwnerDecideInput,
  type WorktreePublishPolicyUpdateInput,
  type WorktreePublishReclaimInput,
} from "@t3tools/contracts/jones/worktreePublish";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { RemoteEnvironmentAuthorization } from "../../authorization/service.ts";
import type { PreparedConnection, PreparedHttpAuthorization } from "../../connection/model.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- Local Jones error with no wire encoding; a Schema migration is outside this upstream sync.
export class WorktreePublishHttpError extends Data.TaggedError("WorktreePublishHttpError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
}> {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeList = Schema.decodeUnknownEffect(WorktreePublishOwnerListResult);
const decodeItem = Schema.decodeUnknownEffect(WorktreePublishOwnerItem);
const decodeDecide = Schema.decodeUnknownEffect(WorktreePublishOwnerDecideResult);
const decodePolicy = Schema.decodeUnknownEffect(WorktreePublishPolicySnapshot);
const decodeReclaim = Schema.decodeUnknownEffect(WorktreePublishReclaimResult);

const decodeError = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    message: Schema.String,
  }),
);

/** Reads answer from the server's own store, after `waitMs` when they wait for a change. */
const READ_TIMEOUT_MS = 15_000;
/** Inspecting a worktree fetches from its Git remote, which the server gives a minute per step. */
const INSPECT_TIMEOUT_MS = 120_000;

function joinBaseUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

const executeOwnerJson = Effect.fn("WorktreePublishHttp.executeOwnerJson")(function* <A>(input: {
  readonly prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly decode: (raw: unknown) => Effect.Effect<A, Schema.SchemaError>;
}): Effect.fn.Return<A, WorktreePublishHttpError, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient;
  const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
  const remoteAuth = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);

  let httpBaseUrl = input.prepared.httpBaseUrl;
  let rejectedAccessToken: string | undefined;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let authorization: PreparedHttpAuthorization | null = input.prepared.httpAuthorization;
    if (authorization?._tag === "Dpop") {
      if (Option.isNone(remoteAuth) || Option.isNone(signer)) {
        return yield* new WorktreePublishHttpError({
          status: 401,
          code: "unauthorized",
          message: "Remote environment authorization is unavailable.",
        });
      }
      const direct = authorization.directConnection;
      if (direct !== undefined) {
        authorization = yield* remoteAuth.value
          .authorizeDirectDpopHttp(direct, rejectedAccessToken)
          .pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- Authorization failures are collapsed on purpose so credential details never reach the caller.
                new WorktreePublishHttpError({
                  status: 401,
                  code: "unauthorized",
                  message: "Could not authorize the remote environment request.",
                }),
            ),
          );
      } else {
        const current = yield* remoteAuth.value
          .authorizeDpopHttp({
            expectedEnvironmentId: input.prepared.environmentId,
            ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
          })
          .pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- Authorization failures are collapsed on purpose so credential details never reach the caller.
                new WorktreePublishHttpError({
                  status: 401,
                  code: "unauthorized",
                  message: "Could not authorize the relay environment request.",
                }),
            ),
          );
        if (input.prepared.target._tag === "RelayConnectionTarget") {
          httpBaseUrl = current.httpBaseUrl;
        }
        authorization = current.httpAuthorization;
      }
    }

    const url = joinBaseUrl(httpBaseUrl, input.path);
    const headers: Record<string, string> = {
      accept: "application/json",
    };

    if (authorization?._tag === "Bearer") {
      headers.authorization = `Bearer ${authorization.token}`;
    } else if (authorization?._tag === "Dpop" && Option.isSome(signer)) {
      const proof = yield* signer.value
        .createProof({ method: input.method, url, accessToken: authorization.accessToken })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- Authorization failures are collapsed on purpose so credential details never reach the caller.
              new WorktreePublishHttpError({
                status: 401,
                code: "unauthorized",
                message: "Could not sign the environment request.",
              }),
          ),
        );
      headers.authorization = `DPoP ${authorization.accessToken}`;
      headers.dpop = proof;
    }

    const baseReq = (
      input.method === "GET" ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeaders(headers));
    const req =
      input.body === undefined
        ? baseReq
        : baseReq.pipe(
            HttpClientRequest.setBody(HttpBody.text(encodeJson(input.body), "application/json")),
          );

    const response = yield* http.execute(req).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        ...(authorization === null ? { credentials: "include" as const } : {}),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }),
      Effect.mapError(
        (cause) =>
          new WorktreePublishHttpError({
            status: 0,
            code: "network_error",
            message: cause instanceof Error ? cause.message : "Network request failed.",
          }),
      ),
    );

    if (
      response.status === 401 &&
      authorization?._tag === "Dpop" &&
      rejectedAccessToken === undefined &&
      attempt === 0
    ) {
      rejectedAccessToken = authorization.accessToken;
      continue;
    }

    const parsed = yield* response.json.pipe(Effect.orElseSucceed(() => null));

    if (response.status < 200 || response.status >= 300) {
      const err = decodeError(parsed);
      return yield* new WorktreePublishHttpError({
        status: response.status,
        code: err._tag === "Some" ? (err.value.code ?? "request_failed") : "request_failed",
        message:
          err._tag === "Some"
            ? err.value.message
            : `Worktree publish request failed (${response.status}).`,
      });
    }

    return yield* input.decode(parsed).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- Decode issues are collapsed on purpose; payload details stay out of the caller-facing error.
          new WorktreePublishHttpError({
            status: 500,
            code: "decode_error",
            message: "Unexpected worktree publish response payload.",
          }),
      ),
    );
  }

  return yield* new WorktreePublishHttpError({
    status: 401,
    code: "unauthorized",
    message: "The environment rejected the renewed session authorization.",
  });
});

/**
 * Gives a read a time limit, so a host that stops answering cannot hold up its caller for ever.
 * Requests that change something get none: giving up closes the connection, and the server then
 * stops following a publish it has already started.
 */
const withReadTimeout = (timeoutMs: number) =>
  Effect.timeoutOrElse({
    duration: timeoutMs,
    orElse: () =>
      Effect.fail(
        new WorktreePublishHttpError({
          status: 0,
          code: "network_error",
          message: "The computer did not answer in time.",
        }),
      ),
  });

export const listWorktreePublishRequests = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  options?: {
    readonly afterRevision?: number;
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
  },
) => {
  const params = new URLSearchParams();
  if (options?.afterRevision !== undefined)
    params.set("afterRevision", String(options.afterRevision));
  if (options?.waitMs !== undefined && options.waitMs > 0)
    params.set("waitMs", String(options.waitMs));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return executeOwnerJson({
    prepared,
    method: "GET",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/requests${suffix}`,
    signal: options?.signal,
    decode: decodeList,
  }).pipe(withReadTimeout((options?.waitMs ?? 0) + READ_TIMEOUT_MS));
};

export const getWorktreePublishRequest = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  requestId: string,
  options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
) =>
  executeOwnerJson({
    prepared,
    method: "GET",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/requests/${encodeURIComponent(requestId)}${options?.refresh ? "?refresh=1" : ""}`,
    signal: options?.signal,
    decode: decodeItem,
  }).pipe(withReadTimeout(INSPECT_TIMEOUT_MS));

export const decideWorktreePublishRequest = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  requestId: string,
  input: WorktreePublishOwnerDecideInput,
) =>
  executeOwnerJson({
    prepared,
    method: "POST",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/requests/${encodeURIComponent(requestId)}/decide`,
    body: input,
    decode: decodeDecide,
  });

export const getWorktreePublishPolicy = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  options?: { readonly signal?: AbortSignal },
) =>
  executeOwnerJson({
    prepared,
    method: "GET",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/policy`,
    signal: options?.signal,
    decode: decodePolicy,
  }).pipe(withReadTimeout(READ_TIMEOUT_MS));

export const updateWorktreePublishPolicy = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  input: WorktreePublishPolicyUpdateInput,
) =>
  executeOwnerJson({
    prepared,
    method: "POST",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/policy`,
    body: input,
    decode: decodePolicy,
  });

export const reclaimWorktreeTakeover = (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  fenceId: string,
  input: WorktreePublishReclaimInput,
) =>
  executeOwnerJson({
    prepared,
    method: "POST",
    path: `${WORKTREE_PUBLISH_OWNER_BASE}/takeovers/${encodeURIComponent(fenceId)}/reclaim`,
    body: input,
    decode: decodeReclaim,
  });
