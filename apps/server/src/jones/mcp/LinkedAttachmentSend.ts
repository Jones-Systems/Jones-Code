import { AttachmentCreateUploadUrlResult } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_ATTACHMENT_FORWARDING_VERSION,
} from "@t3tools/contracts/jones/threadAttachmentForwarding";
import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendReceiptLookupResult,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import type { LinkedMessageOrigin } from "../peerTransport/LinkedMessageOrigin.ts";
import { canonicalJson, canonicalSendArguments } from "../remoteDelegation/shared.ts";
import { readSources } from "./ThreadAttachmentForwarding.ts";
import * as Bundle from "./threadAttachmentBundle.ts";

const decodeSend = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendInput);
const Empty = Schema.Struct({});
const unsupported = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "The linked environment does not support attachment forwarding. Update it before sending screenshots.",
  });
const uploadFailed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "The linked attachment upload failed before the message was sent. Verify the link and retry the same request.",
  });

interface Route {
  readonly environmentId: EnvironmentId;
  readonly expectedGeneration?: string;
  readonly limits: Peers.PeerCallLimits;
  readonly origin: LinkedMessageOrigin;
}

export class LinkedAttachmentSend extends Context.Service<
  LinkedAttachmentSend,
  {
    readonly checkCapability: (
      environmentId: EnvironmentId,
      limits: Peers.PeerCallLimits,
      expectedGeneration?: string,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly send: (
      scope: McpInvocationScope,
      route: Route,
      args: Record<string, unknown>,
      invoke: (
        generation: string,
      ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  }
>()("t3/jones/mcp/LinkedAttachmentSend") {}

const make = Effect.gen(function* () {
  const peers = yield* Peers.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof readSources>>
    | Effect.Services<ReturnType<typeof Bundle.pack>>
  >();
  const lanes = yield* KeyedLock.make<string>();

  const checkCapability: LinkedAttachmentSend["Service"]["checkCapability"] = Effect.fn(
    "LinkedAttachmentSend.checkCapability",
  )(function* (environmentId, limits, expectedGeneration) {
    const { features } = yield* peers.call({
      environmentId,
      limits,
      tool: "orchestrator_capabilities",
      arguments: {},
      ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
      success: OrchestratorMcpCapabilitiesResult,
    });
    if (features.threadAttachmentForwardingVersion !== THREAD_ATTACHMENT_FORWARDING_VERSION)
      return yield* unsupported();
  });

  const send: LinkedAttachmentSend["Service"]["send"] = Effect.fn("LinkedAttachmentSend.send")(
    function* (scope, route, args, invoke) {
      const input = yield* decodeSend(args).pipe(Effect.mapError(uploadFailed));
      const { clientRequestId, forwardedAttachments, threadId } = input;
      if (clientRequestId === undefined || forwardedAttachments === undefined)
        return yield* uploadFailed();
      const { environmentId, origin, limits } = route;
      const lane = canonicalJson([environmentId, origin.thread?.threadId ?? null, clientRequestId]);
      return yield* lanes.withLock(
        lane,
        Effect.gen(function* () {
          const resolved = yield* links.resolve(environmentId).pipe(Effect.mapError(uploadFailed));
          if (
            resolved.link.access === "read-only" ||
            (route.expectedGeneration !== undefined &&
              resolved.generation !== route.expectedGeneration)
          )
            return yield* uploadFailed();
          const binding = {
            environmentId,
            origin,
            limits,
            expectedGeneration: resolved.generation,
          };
          // Before opening any source or requesting upload space, recover an accepted send.
          const requestDigest = Hex.encode(
            yield* digest
              .digest(Digest.sha256, new TextEncoder().encode(canonicalSendArguments(args)))
              .pipe(Effect.mapError(uploadFailed)),
          );
          const receipt = yield* Peers.lookupSendReceipt(peers, {
            ...binding,
            request: { threadId, clientRequestId, requestDigest },
            success: OrchestratorMcpThreadSendReceiptLookupResult,
          });
          if (
            receipt.environmentId !== environmentId ||
            receipt.threadId !== threadId ||
            receipt.clientRequestId !== clientRequestId ||
            receipt.requestDigest !== requestDigest
          )
            return yield* uploadFailed();
          if (receipt.outcome === "accepted") return receipt.sent;
          if (receipt.outcome === "rejected")
            return yield* Bundle.invalid("The linked environment refused the original send.");

          const sources = yield* readSources(scope, forwardedAttachments).pipe(
            Effect.provide(context),
          );
          const bytes = yield* Bundle.pack(sources).pipe(Effect.provide(context));
          const forwardedSend = { threadId, clientRequestId, forwardedAttachments };
          const prepared = yield* peers
            .call({
              ...binding,
              tool: "t3_attachment_prepare_upload",
              arguments: {
                upload: Bundle.uploadMetadata(bytes.byteLength),
                forwardedSend,
              },
              success: AttachmentCreateUploadUrlResult,
            })
            .pipe(Effect.mapError(uploadFailed));
          const discard = peers
            .call({
              ...binding,
              tool: "t3_attachment_discard",
              arguments: { attachmentId: prepared.attachmentId, forwardedSend },
              success: Empty,
            })
            .pipe(Effect.ignore);
          const upload = Effect.scoped(
            Effect.gen(function* () {
              const response = yield* http.execute(
                HttpClientRequest.post(new URL(prepared.relativeUrl, resolved.url).href).pipe(
                  HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/octet-stream")),
                ),
              );
              if (response.status !== 204) return yield* uploadFailed();
            }),
          ).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.timeout("45 seconds"),
            Effect.mapError(uploadFailed),
            Effect.onError(() => discard),
          );
          yield* upload;
          // An admission may still need these bytes after this call returns. Unknown outcomes
          // keep only this keyed upload, which the recipient or normal pending sweep reclaims.
          return yield* invoke(resolved.generation).pipe(
            Effect.tap(() => discard),
            Effect.tapError((error) =>
              error.code === "orchestration_error" || error.code === "remote_admission_pending"
                ? Effect.void
                : discard,
            ),
          );
        }),
      );
    },
  );
  return LinkedAttachmentSend.of({ checkCapability, send });
});

export const layer = Layer.effect(LinkedAttachmentSend, make);
