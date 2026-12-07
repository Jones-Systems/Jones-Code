import {
  JonesFeedbackPayloadV1,
  type DispatcherSlotState,
  type ExternalRequestError,
  type ExternalRequestTarget,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import type * as RelayDeliveryProof from "../../scheduledTasks/RelayDeliveryProof.ts";
import {
  constantTimeEquals,
  verifyWebhookSignature,
} from "../../scheduledTasks/webhookVerification.ts";
import { classifyExternalRisk, EXTERNAL_REQUEST_CLASSIFIER_VERSION } from "./classifier.ts";
import { externalContentDigest, sha256 } from "./digest.ts";
import { proposeRoute } from "./routing.ts";
import * as Store from "./store.ts";

export const EXTERNAL_REQUEST_HOOK_PREFIX = "jxr-";
export const EXTERNAL_REQUEST_MAX_BODY_BYTES = 64 * 1024;
const EXTERNAL_REQUEST_WINDOW_MS = 60_000;
export const EXTERNAL_REQUEST_RATE_LIMIT = 20;
export const EXTERNAL_REQUEST_PENDING_LIMIT = 100;
const REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const hookIdPattern = /^jxr-[a-f0-9]{16}$/u;
const signature = { header: "x-feedback-signature", prefix: "sha256=", encoding: "hex" } as const;
const tokenPattern = /^[a-f0-9]{64}$/u;
const emptyTokenHash = "0".repeat(64);
const decode = Schema.decodeUnknownEffect(JonesFeedbackPayloadV1, { onExcessProperty: "error" });

type IntakeError =
  | "not_found"
  | "invalid_signature"
  | "body_too_large"
  | "invalid_request"
  | "forbidden_origin"
  | "content_conflict"
  | "rate_limited"
  | "pending_limit";
export type IntakeResult =
  | { readonly kind: "accepted"; readonly deliveryId: string; readonly duplicate: boolean }
  | { readonly kind: IntakeError };
type IntakeInput = {
  readonly hookId: string;
  readonly token: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly readBody: Effect.Effect<Uint8Array, IntakeError>;
  readonly relayDeliveryId: Effect.Effect<Option.Option<string>>;
};

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** Bound recursion before decoding and canonicalizing public JSON. */
const withinNestingLimit = (value: unknown) => {
  const pending: Array<readonly [unknown, number]> = [[value, 0]];
  while (pending.length > 0) {
    const [entry, depth] = pending.pop()!;
    if (depth > 24) return false;
    if (entry !== null && typeof entry === "object") {
      for (const child of Object.values(entry)) pending.push([child, depth + 1]);
    }
  }
  return true;
};
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const invalidPayload = (): IntakeError => "invalid_request";
const parsePayload = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalidPayload,
  });
  const value = yield* decodeJson(text).pipe(Effect.mapError(invalidPayload));
  if (!withinNestingLimit(value)) return yield* Effect.fail<IntakeError>("invalid_request");
  return yield* decode(value).pipe(Effect.mapError(invalidPayload));
});

export const receiveExternalRequest = Effect.fnUntraced(function* (
  input: IntakeInput,
  live: {
    readonly dispatcher: Effect.Effect<DispatcherSlotState | undefined>;
    readonly thread: (
      threadId: ExternalRequestTarget["threadId"],
    ) => Effect.Effect<ExternalRequestTarget | undefined>;
  },
) {
  if (!hookIdPattern.test(input.hookId)) return { kind: "not_found" } as const;
  const sql = yield* SqlClient.SqlClient;
  const link = yield* Store.getLink(input.hookId);
  const valid = yield* constantTimeEquals(link?.tokenHash || emptyTokenHash, sha256(input.token));
  if (!link?.enabled || !tokenPattern.test(input.token) || !valid)
    return { kind: "not_found" } as const;

  const authenticated = yield* Effect.gen(function* () {
    const body = yield* input.readBody;
    if (body.byteLength > EXTERNAL_REQUEST_MAX_BODY_BYTES)
      return yield* Effect.fail<IntakeError>("body_too_large");
    if (
      !(yield* verifyWebhookSignature({
        signature,
        secret: link.signingSecret,
        headers: input.headers,
        body,
      }))
    )
      return yield* Effect.fail<IntakeError>("invalid_signature");
    const payload = yield* parsePayload(body);
    if (
      (link.allowedOrigins.length > 0 && !link.allowedOrigins.includes(payload.origin)) ||
      (link.projectKey !== undefined &&
        payload.projectKey !== undefined &&
        payload.projectKey !== link.projectKey)
    )
      return yield* Effect.fail<IntakeError>("forbidden_origin");
    return payload;
  }).pipe(Effect.result);
  if (authenticated._tag === "Failure")
    return { kind: authenticated.failure } satisfies IntakeResult;
  const payload = authenticated.success;
  const canonicalContentDigest = externalContentDigest(payload);

  // Resolve the owner's policy outside the writer transaction. Intake never dispatches.
  const proposed = proposeRoute(link, payload, {
    ...(link.route.kind === "dispatcher" ? { dispatcher: yield* live.dispatcher } : {}),
    ...(link.route.kind === "thread" ? { thread: yield* live.thread(link.route.threadId) } : {}),
  });
  const relayDeliveryId = yield* input.relayDeliveryId;
  const random = yield* SecureRandom.SecureRandom;
  return yield* sql.withTransaction(
    Effect.gen(function* (): Effect.fn.Return<
      IntakeResult,
      | Effect.Error<ReturnType<typeof Store.getLink>>
      | Effect.Error<ReturnType<typeof Store.insertRequest>>,
      SqlClient.SqlClient
    > {
      const current = yield* Store.getLink(link.linkId);
      if (!current?.enabled) return { kind: "not_found" };
      const previous = yield* Store.findSubmission(link.linkId, payload.submissionId);
      if (previous !== undefined) {
        return previous.digest === canonicalContentDigest
          ? { kind: "accepted", deliveryId: previous.deliveryId, duplicate: true }
          : { kind: "content_conflict" };
      }
      const now = yield* Clock.currentTimeMillis;
      const receivedAt = iso(now);
      const counts = yield* Store.countAdmission(
        link.linkId,
        iso(now - EXTERNAL_REQUEST_WINDOW_MS),
        receivedAt,
      );
      if (counts.recent >= EXTERNAL_REQUEST_RATE_LIMIT) return { kind: "rate_limited" };
      if (counts.pending >= EXTERNAL_REQUEST_PENDING_LIMIT) return { kind: "pending_limit" };
      const id = Hex.encode(yield* random.randomBytes(16));
      const deliveryId = Option.getOrElse(relayDeliveryId, () => `jxd-${id}`);
      const { risk, signals } = classifyExternalRisk(payload.note, payload.category);
      yield* Store.insertRequest({
        requestId: `jxr-request-${id}`,
        linkId: link.linkId,
        payload,
        deliveryId,
        canonicalContentDigest,
        risk,
        riskSignals: signals,
        classifierVersion: EXTERNAL_REQUEST_CLASSIFIER_VERSION,
        proposedRoute: proposed.route,
        receivedAt,
        expiresAt: iso(now + REQUEST_TTL_MS),
      });
      return { kind: "accepted", deliveryId, duplicate: false };
    }),
  );
});

const readHttpBody = Effect.fn("ExternalRequests.readHttpBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (!Number.isFinite(contentLength) || contentLength > EXTERNAL_REQUEST_MAX_BODY_BYTES)
    return yield* Effect.fail<IntakeError>("body_too_large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* request.stream.pipe(
    Stream.mapError((): IntakeError => "invalid_request"),
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > EXTERNAL_REQUEST_MAX_BODY_BYTES) return Effect.fail<IntakeError>("body_too_large");
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const response = (
  status: number,
  outcome: string,
  body: Record<string, string>,
  headers?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...headers, "x-t3-hook-outcome": outcome },
  });

export const handleExternalRequestHook = Effect.fnUntraced(function* (
  receive: ((input: IntakeInput) => Effect.Effect<IntakeResult, ExternalRequestError>) | undefined,
  params: { readonly hookId: string; readonly token: string },
  request: HttpServerRequest.HttpServerRequest,
  relayProof: RelayDeliveryProof.RelayDeliveryProof["Service"],
) {
  if (receive === undefined) return response(404, "not_found", { error: "hook_not_found" });
  if (request.method !== "POST")
    return response(405, "method_not_allowed", { error: "method_not_allowed" }, { allow: "POST" });
  const result = yield* receive({
    ...params,
    headers: request.headers,
    readBody: readHttpBody(request),
    relayDeliveryId: relayProof
      .verify({ headers: request.headers, hookId: params.hookId })
      .pipe(Effect.map((proof) => Option.map(proof, (delivery) => delivery.deliveryId))),
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("External request intake failed", { linkId: params.hookId }).pipe(
        Effect.as({ kind: "unavailable" } as const),
      ),
    ),
  );
  switch (result.kind) {
    case "accepted":
      return response(202, result.duplicate ? "duplicate" : "accepted", {
        deliveryId: result.deliveryId,
      });
    case "not_found":
      return response(404, "not_found", { error: "hook_not_found" });
    case "invalid_signature":
      return response(401, "rejected_signature", { error: result.kind });
    case "invalid_request":
      return response(400, "invalid", { error: result.kind });
    case "body_too_large":
      return response(413, result.kind, { error: result.kind });
    case "forbidden_origin":
      return response(403, result.kind, { error: result.kind });
    case "content_conflict":
      return response(409, result.kind, { error: result.kind });
    case "rate_limited":
    case "pending_limit":
      return response(429, result.kind, { error: result.kind }, { "retry-after": "60" });
    case "unavailable":
      return response(503, result.kind, { error: "delivery_not_recorded" }, { "retry-after": "1" });
  }
});
