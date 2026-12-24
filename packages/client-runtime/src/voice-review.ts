import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { ThreadRegistryAssociationPayload } from "@t3tools/contracts/threadRegistry";
import {
  VoiceReviewError,
  type VoiceReviewAction,
  type VoiceReviewMutationPayload,
  VoiceReviewEditSavePayload,
  VoiceReviewEditCancelPayload,
  VoiceReviewSendReviewedPayload,
  VoiceReviewHoldSettingsPayload,
} from "@t3tools/contracts/voiceReview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { RemoteEnvironmentAuthorization } from "./authorization/service.ts";
import type { PreparedConnection } from "./connection/model.ts";
import type { ManagedRelayDpopSigner } from "./relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./state/environmentHttpAuth.ts";

export interface VoiceReviewClientOptions {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly timeoutMs?: number;
}
/**
 * Client-local failure for a Voice Review request that never left this client, such as a
 * missing connection or a payload that fails local validation (`reason: "invalid-payload"`).
 * Nothing reached the server, so the draft cannot have changed. It never crosses the wire and
 * is not a contract error.
 */
export class VoiceReviewNotDispatchedError extends Schema.TaggedError<VoiceReviewNotDispatchedError>()(
  "VoiceReviewNotDispatchedError",
  { reason: Schema.optionalKey(Schema.Literal("invalid-payload")) },
) {}

/** A payload that failed local validation; retrying the same payload cannot help. */
const invalidPayload = () => new VoiceReviewNotDispatchedError({ reason: "invalid-payload" });

const isReviewError = Schema.is(VoiceReviewError);
const isWrappedFetchError = Schema.is(
  Schema.TaggedStruct("RemoteEnvironmentAuthFetchError", {
    cause: Schema.Unknown,
  }),
);
const decodeEditSave = Schema.decodeUnknownEffect(VoiceReviewEditSavePayload);
const decodeEditCancel = Schema.decodeUnknownEffect(VoiceReviewEditCancelPayload);
const decodeSendReviewed = Schema.decodeUnknownEffect(VoiceReviewSendReviewedPayload);
const decodeSendOptions = HttpApiClient.decodeResponse(EnvironmentHttpApi, {
  group: "voiceReview",
  endpoint: "sendOptions",
});
const decodeHoldSettings = HttpApiClient.decodeResponse(EnvironmentHttpApi, {
  group: "voiceReview",
  endpoint: "holdSettings",
});
const decodeHoldSettingsPayload = Schema.decodeUnknownEffect(VoiceReviewHoldSettingsPayload);
/** An old server answers an unmatched GET with a bare 404 or its no-store web shell. */
const isMissingServerRoute = (response: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
}) => {
  const contentType = response.headers["content-type"]?.split(";", 1)[0];
  return (
    (response.status === 404 && (contentType === undefined || contentType === "text/plain")) ||
    (response.status === 200 &&
      contentType === "text/html" &&
      response.headers["cache-control"] === "no-store" &&
      response.headers["x-content-type-options"] === "nosniff")
  );
};
const unwrapReviewError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) => {
      if (isReviewError(error)) return error;
      if (isWrappedFetchError(error) && isReviewError(error.cause)) return error.cause;
      return error;
    }),
  );
const authorization = (input: VoiceReviewClientOptions) =>
  input.remoteAuthorization === undefined
    ? Effect.serviceOption(RemoteEnvironmentAuthorization)
    : Effect.succeed(input.remoteAuthorization);

export const fetchVoiceReviewDrafts = Effect.fn("clientRuntime.voiceReview.list")(function* (
  input: VoiceReviewClientOptions & {
    readonly scope?: "pending" | "recent";
    readonly limit?: number;
  },
) {
  const query = { scope: input.scope ?? "pending", limit: input.limit ?? 50 };
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "GET",
      timeoutMs: input.timeoutMs ?? 15_000,
      url: (urls) => urls.list({ query }),
      request: ({ client, headers }) => client.list({ query, headers }),
    }),
  );
});

export const fetchVoiceReviewDraft = Effect.fn("clientRuntime.voiceReview.get")(function* (
  input: VoiceReviewClientOptions & { readonly id: string },
) {
  const params = { id: input.id };
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "GET",
      timeoutMs: input.timeoutMs ?? 15_000,
      url: (urls) => urls.get({ params }),
      request: ({ client, headers }) => client.get({ params, headers }),
    }),
  );
});

export const mutateVoiceReviewDraft = Effect.fn("clientRuntime.voiceReview.mutate")(function* (
  input: VoiceReviewClientOptions & {
    readonly id: string;
    readonly action: VoiceReviewAction;
    readonly payload: VoiceReviewMutationPayload;
  },
) {
  const params = { id: input.id };
  const endpoint = {
    pause: "pause",
    play: "play",
    "edit-begin": "editBegin",
    "edit-save": "editSave",
    "edit-cancel": "editCancel",
    "send-now": "sendNow",
    delete: "delete",
  } as const;
  // Validate lease-carrying payloads before any request, so a local failure is never mistaken
  // for an outcome the server might have applied.
  const editSave =
    input.action === "edit-save"
      ? yield* decodeEditSave(input.payload).pipe(Effect.mapError(invalidPayload))
      : null;
  const editCancel =
    input.action === "edit-cancel"
      ? yield* decodeEditCancel(input.payload).pipe(Effect.mapError(invalidPayload))
      : null;
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "POST",
      timeoutMs: input.timeoutMs ?? 25_000,
      url: (urls) => urls[endpoint[input.action]]({ params }),
      request: ({ client, headers }) => {
        const args = { params, headers, payload: input.payload };
        switch (input.action) {
          case "edit-save":
            return client.editSave({ ...args, payload: editSave! });
          case "edit-cancel":
            return client.editCancel({ ...args, payload: editCancel! });
          default:
            return client[endpoint[input.action]](args);
        }
      },
    }),
  );
});

/** Returns null when the environment or its broker lacks the reviewed-send capability. */
export const fetchVoiceReviewSendOptions = Effect.fn("clientRuntime.voiceReview.sendOptions")(
  function* (input: VoiceReviewClientOptions & { readonly id: string }) {
    const params = { id: input.id };
    return yield* unwrapReviewError(
      executeAuthenticatedEnvironmentHttpRequest({
        ...input,
        remoteAuthorization: yield* authorization(input),
        group: "voiceReview",
        method: "GET",
        timeoutMs: input.timeoutMs ?? 25_000,
        requestInit: { redirect: "error" },
        url: (urls) => urls.sendOptions({ params }),
        request: ({ client, headers }) =>
          client
            .sendOptions({ params, headers, responseMode: "response-only" })
            .pipe(
              Effect.flatMap((response) =>
                isMissingServerRoute(response) ? Effect.succeed(null) : decodeSendOptions(response),
              ),
            ),
      }),
    );
  },
);

export const sendReviewedVoiceDraft = Effect.fn("clientRuntime.voiceReview.sendReviewed")(
  function* (
    input: VoiceReviewClientOptions & {
      readonly id: string;
      readonly payload: VoiceReviewSendReviewedPayload;
    },
  ) {
    const params = { id: input.id };
    const payload = yield* decodeSendReviewed(input.payload).pipe(Effect.mapError(invalidPayload));
    return yield* unwrapReviewError(
      executeAuthenticatedEnvironmentHttpRequest({
        ...input,
        remoteAuthorization: yield* authorization(input),
        group: "voiceReview",
        method: "POST",
        timeoutMs: input.timeoutMs ?? 25_000,
        requestInit: { redirect: "error" },
        url: (urls) => urls.sendReviewed({ params }),
        request: ({ client, headers }) => client.sendReviewed({ params, headers, payload }),
      }),
    );
  },
);

/**
 * The source's review time. Null when this server or its broker has no review-time route, so a
 * caller can say the setting is unavailable instead of showing a value it never read.
 */
export const fetchVoiceReviewHoldSettings = Effect.fn("clientRuntime.voiceReview.holdSettings")(
  function* (input: VoiceReviewClientOptions) {
    return yield* unwrapReviewError(
      executeAuthenticatedEnvironmentHttpRequest({
        ...input,
        remoteAuthorization: yield* authorization(input),
        group: "voiceReview",
        method: "GET",
        timeoutMs: input.timeoutMs ?? 15_000,
        requestInit: { redirect: "error" },
        url: (urls) => urls.holdSettings(),
        request: ({ client, headers }) =>
          client
            .holdSettings({ headers, responseMode: "response-only" })
            .pipe(
              Effect.flatMap((response) =>
                isMissingServerRoute(response)
                  ? Effect.succeed(null)
                  : decodeHoldSettings(response),
              ),
            ),
      }),
    );
  },
);

/** Changes the review time for new prompts. A stale `expected_revision` fails as a conflict. */
export const updateVoiceReviewHoldSettings = Effect.fn(
  "clientRuntime.voiceReview.updateHoldSettings",
)(function* (
  input: VoiceReviewClientOptions & { readonly payload: VoiceReviewHoldSettingsPayload },
) {
  const payload = yield* decodeHoldSettingsPayload(input.payload).pipe(
    Effect.mapError(invalidPayload),
  );
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "PUT",
      timeoutMs: input.timeoutMs ?? 25_000,
      requestInit: { redirect: "error" },
      url: (urls) => urls.updateHoldSettings(),
      request: ({ client, headers }) => client.updateHoldSettings({ headers, payload }),
    }),
  );
});

export const fetchVoiceReviewRecent = Effect.fn("clientRuntime.voiceReview.recent")(function* (
  input: VoiceReviewClientOptions & { readonly limit?: number },
) {
  const query = { limit: input.limit ?? 50 };
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "GET",
      timeoutMs: input.timeoutMs ?? 15_000,
      url: (urls) => urls.recent({ query }),
      request: ({ client, headers }) => client.recent({ query, headers }),
    }),
  );
});

export const fetchThreadRegistrySnapshot = Effect.fn("clientRuntime.voiceReview.registrySnapshot")(
  function* (
    input: VoiceReviewClientOptions & { readonly limit?: number; readonly cursor?: string },
  ) {
    const query = {
      limit: input.limit ?? 50,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    };
    return yield* unwrapReviewError(
      executeAuthenticatedEnvironmentHttpRequest({
        ...input,
        remoteAuthorization: yield* authorization(input),
        group: "voiceReview",
        method: "GET",
        timeoutMs: input.timeoutMs ?? 15_000,
        url: (urls) => urls.registrySnapshot({ query }),
        request: ({ client, headers }) => client.registrySnapshot({ query, headers }),
      }),
    );
  },
);

/** Most registry pages one read follows; beyond this the composed snapshot is partial. */
const THREAD_REGISTRY_MAX_PAGES = 5;

/**
 * Reads the thread registry across `next_cursor` pages, up to {@link THREAD_REGISTRY_MAX_PAGES},
 * keeping every page from one `snapshot_revision`. A revision change restarts the read once; a
 * second change, more pages than the cap, or a failed later page returns what was read marked
 * `partial`. Only a failed first page fails the read.
 */
export const fetchThreadRegistrySnapshotPages = Effect.fn(
  "clientRuntime.voiceReview.registrySnapshotPages",
)(function* (input: VoiceReviewClientOptions & { readonly limit?: number }) {
  const { limit } = input;
  const page = (cursor?: string) =>
    fetchThreadRegistrySnapshot({
      ...input,
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
    });
  for (let attempt = 0; ; attempt++) {
    const first = yield* page();
    const threads = [...first.threads];
    const unavailable = new Set(first.unavailable);
    let partial = first.partial;
    let cursor = first.next_cursor;
    let restart = false;
    for (let pages = 1; cursor !== null && pages < THREAD_REGISTRY_MAX_PAGES; pages++) {
      const result = yield* Effect.result(page(cursor));
      // Keep the pages already read; the cursor stays so the snapshot reads as incomplete.
      if (result._tag === "Failure") break;
      const next = result.success;
      if (next.snapshot_revision !== first.snapshot_revision) {
        if (attempt === 0) {
          restart = true;
        } else {
          partial = true;
          cursor = null;
        }
        break;
      }
      threads.push(...next.threads);
      for (const name of next.unavailable) unavailable.add(name);
      partial ||= next.partial;
      cursor = next.next_cursor;
    }
    if (restart) continue;
    return {
      ...first,
      threads,
      unavailable: [...unavailable],
      partial: partial || cursor !== null,
      next_cursor: cursor,
    };
  }
});

export const fetchThreadRegistryWorkstreams = Effect.fn(
  "clientRuntime.voiceReview.registryWorkstreams",
)(function* (input: VoiceReviewClientOptions & {}) {
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "GET",
      timeoutMs: input.timeoutMs ?? 15_000,
      url: (urls) => urls.registryWorkstreams(),
      request: ({ client, headers }) => client.registryWorkstreams({ headers }),
    }),
  );
});

export const fetchVoiceReviewDiagnostics = Effect.fn("clientRuntime.voiceReview.diagnostics")(
  function* (input: VoiceReviewClientOptions & { readonly id: string }) {
    const params = { id: input.id };
    return yield* unwrapReviewError(
      executeAuthenticatedEnvironmentHttpRequest({
        ...input,
        remoteAuthorization: yield* authorization(input),
        group: "voiceReview",
        method: "GET",
        timeoutMs: input.timeoutMs ?? 15_000,
        url: (urls) => urls.diagnostics({ params }),
        request: ({ client, headers }) => client.diagnostics({ params, headers }),
      }),
    );
  },
);

const decodeThreadRegistryAssociation = Schema.decodeEffect(ThreadRegistryAssociationPayload);

export const correctThreadRegistryAssociation = Effect.fn(
  "clientRuntime.voiceReview.correctAssociation",
)(function* (
  input: VoiceReviewClientOptions & {
    readonly payload: ThreadRegistryAssociationPayload;
  },
) {
  const payload = yield* decodeThreadRegistryAssociation(input.payload).pipe(
    Effect.mapError(invalidPayload),
  );
  return yield* unwrapReviewError(
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      remoteAuthorization: yield* authorization(input),
      group: "voiceReview",
      method: "POST",
      timeoutMs: input.timeoutMs ?? 15_000,
      url: (urls) => urls.correctAssociation(),
      request: ({ client, headers }) => client.correctAssociation({ payload, headers }),
    }),
  );
});
