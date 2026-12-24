import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendReceiptLookupInput,
  PeerSendReceiptResult,
  LINKED_SEND_RECEIPT_VERSION,
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import {
  isReceiptError,
  type RemoteSendReceiptError,
  type SendPreparationPorts,
} from "./SendPreparation.ts";
import { canonicalSendArguments } from "./shared.ts";
import { callerKeyNamespace } from "../mcp/callerKeyNamespace.ts";
import type {
  ReceiptLookup,
  ReceiptOutcome,
  RemoteSendReceiptPorts,
  SendCapture,
} from "../orchestration/RemoteSendReceiptStore.ts";
const encodeSendInput = Schema.encodeUnknownEffect(OrchestratorMcpThreadSendInput);
const decodeLookupInput = Schema.decodeEffect(OrchestratorMcpThreadSendReceiptLookupInput);
const decodeLookupResult = Schema.decodeEffect(PeerSendReceiptResult);
const receiptVersion = REMOTE_FOLLOW_UP_RECEIPT_VERSION;

export type SendInput = OrchestratorMcpThreadSendInput;
export type ReceiptLookupInput = OrchestratorMcpThreadSendReceiptLookupInput;
export type { SendCapture };
export interface SendIngressPorts {
  readonly remoteSendReceipts?: NonNullable<SendPreparationPorts["remoteSendReceipts"]> & {
    readonly available?: Effect.Effect<boolean, RemoteSendReceiptError>;
    readonly linked?: RemoteSendReceiptPorts["linked"];
    readonly withSendCommit: <A, E, R>(
      capture: SendCapture,
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, E | RemoteSendReceiptError, R>;
    readonly lookup: (
      input: ReceiptLookup,
    ) => Effect.Effect<ReceiptOutcome, RemoteSendReceiptError>;
  };
}
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Durable send receipts are unavailable; nothing was sent.",
  });
const failed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Send receipt reconciliation failed. Retain the original command key; do not resend a replacement.",
  });
const namespace = (scope: McpInvocationScope) => {
  const client = scope.client;
  return client?.linked === true &&
    client.remoteOrigin?.linkSessionId === client.sessionId &&
    scope.thread === undefined &&
    scope.requestNamespace.length > 0
    ? scope.requestNamespace
    : undefined;
};

// Session and namespace are authenticated by the receiver. The peer labels supplement
// that binding and cannot substitute for it, even when a forwarded key matches.
const linkedPeer = (scope: McpInvocationScope) => {
  const origin = scope.client?.remoteOrigin;
  if (namespace(scope) === undefined || origin === undefined) return undefined;
  return {
    linkSessionId: origin.linkSessionId,
    sourceEnvironmentId: origin.environmentId,
    sourceThreadId: origin.thread?.threadId ?? null,
    destinationId: scope.environmentId,
  };
};

export const make = Effect.fn("RemoteSendIngress.make")(function* (owner: SendIngressPorts) {
  const digest = yield* Digest.Digest;
  return {
    capabilities: Effect.fn("RemoteSendIngress.capabilities")(function* (
      scope: McpInvocationScope,
    ) {
      const available = owner.remoteSendReceipts?.available;
      if (namespace(scope) === undefined || available === undefined) return {};
      if (!(yield* available.pipe(Effect.orElseSucceed(() => false)))) return {};
      const linked = owner.remoteSendReceipts?.linked;
      const proofs =
        linked !== undefined && (yield* linked.available.pipe(Effect.orElseSucceed(() => false)));
      return {
        ...(proofs ? { linkedSendReceiptVersion: LINKED_SEND_RECEIPT_VERSION } : {}),
        remoteFollowUpSendVersion: receiptVersion,
        remoteFollowUpReceiptVersion: receiptVersion,
      } as const;
    }),
    commit: Effect.fn("RemoteSendIngress.commit")(function* <E, R>(
      scope: McpInvocationScope,
      input: SendInput,
      identity: {
        readonly key: string;
        readonly commandId: CommandId;
        readonly messageId: MessageId;
        readonly link: string;
      },
      operation: Effect.Effect<OrchestratorMcpThreadSendResult, E, R>,
    ) {
      const linked = scope.client?.linked === true;
      if (!linked && input.forwardedAttachments === undefined) return yield* operation;
      const originNamespace = linked ? namespace(scope) : callerKeyNamespace(scope);
      if (originNamespace === undefined || owner.remoteSendReceipts === undefined)
        return yield* unavailable();
      const expectedCommandId = CommandId.make(
        `command:mcp:${encodeURIComponent(originNamespace)}:thread-send:${encodeURIComponent(identity.key)}`,
      );
      if (
        identity.commandId !== expectedCommandId ||
        (input.clientRequestId !== undefined && input.clientRequestId !== identity.key)
      )
        return yield* unavailable();
      // Match the forwarding sender's final wire arguments, with routing removed.
      // No caller-supplied namespace is accepted or included as authority.
      const encoded = yield* encodeSendInput(input).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The send input does not match the attachment and message contract.",
            }),
        ),
      );
      const requestDigest = Hex.encode(
        yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(canonicalSendArguments(encoded)))
          .pipe(Effect.mapError(failed)),
      );
      // Delegated follow-ups carry a target creation fence. Leave their v1 protocol intact.
      const peer =
        input.expectedThreadCreatedAt === undefined &&
        input.clientRequestId !== undefined &&
        /^fwd:[0-9a-f]{64}$/.test(input.clientRequestId)
          ? linkedPeer(scope)
          : undefined;
      return yield* owner.remoteSendReceipts
        .withSendCommit(
          {
            originNamespace,
            clientRequestId: identity.key,
            requestDigest,
            threadId: input.threadId,
            messageId: identity.messageId,
            link: identity.link,
            ...(peer === undefined ? {} : { linkedPeer: peer }),
            ...(input.expectedThreadCreatedAt === undefined
              ? {}
              : { expectedThreadCreatedAt: input.expectedThreadCreatedAt }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
          },
          operation,
        )
        .pipe(Effect.mapError((error) => (isReceiptError(error) ? failed() : error)));
    }),
    lookup: Effect.fn("RemoteSendIngress.lookup")(function* (
      scope: McpInvocationScope,
      input: ReceiptLookupInput,
    ) {
      yield* decodeLookupInput(input).pipe(Effect.mapError(failed));
      const originNamespace = namespace(scope);
      const linkSessionId = scope.client?.sessionId;
      if (
        originNamespace === undefined ||
        linkSessionId === undefined ||
        owner.remoteSendReceipts === undefined
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Send receipt lookup is unavailable. The original send outcome is unknown. Do not resend.",
        });
      if (input.clientRequestId.length === 0 || !/^[0-9a-f]{64}$/.test(input.requestDigest))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Exact command key and SHA-256 digest are required.",
        });
      const request = { ...input, originNamespace, linkSessionId };
      const peer = linkedPeer(scope);
      const { linked, lookup } = owner.remoteSendReceipts;
      const receipt =
        input.receiptVersion === LINKED_SEND_RECEIPT_VERSION
          ? peer === undefined || linked === undefined
            ? { outcome: "unknown" as const, sent: null }
            : yield* linked.lookup(request, peer)
          : yield* lookup(request).pipe(Effect.mapError(failed));
      return yield* decodeLookupResult({
        version: input.receiptVersion ?? receiptVersion,
        environmentId: scope.environmentId,
        threadId: input.threadId,
        clientRequestId: input.clientRequestId,
        requestDigest: input.requestDigest,
        ...receipt,
      }).pipe(Effect.mapError(failed));
    }),
  };
});
