import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LINKED_SEND_REJECTION_NOTICE,
  type LinkedSendReceiptInput,
  type LinkedSendReceiptResult,
} from "@t3tools/contracts/jones/linkedSendReceipt";
import {
  LINKED_SEND_RECEIPT_VERSION,
  LinkedSendPeerReceipt,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendReceiptLookupResult,
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { interactionModeRank, runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import { type Caller, unavailable } from "../../mcp/threadAccess.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import { callerKeyNamespace, forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { findFollowUpOwner } from "../remoteDelegation/IntentStore.ts";
import { canonicalJson, canonicalSendArguments } from "../remoteDelegation/shared.ts";
import type { LinkedMessageOrigin } from "./LinkedMessageOrigin.ts";

const Binding = Schema.Struct({
  forwarded_key: Schema.NonEmptyString,
  owner_digest: Schema.NonEmptyString,
  destination_id: Schema.NonEmptyString,
  thread_id: Schema.NonEmptyString,
  link_generation: Schema.NonEmptyString,
  receipt_version: Schema.Literal(REMOTE_FOLLOW_UP_RECEIPT_VERSION),
  request_digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  runtime_mode: RuntimeMode,
  interaction_mode: ProviderInteractionMode,
});
const decodeBinding = Schema.decodeUnknownEffect(Binding);
const capabilities = Schema.Struct({ features: Schema.Record(Schema.String, Schema.Unknown) });
const unknown = { outcome: "unknown", sent: null } as const;
const conflict = () =>
  new OrchestratorMcpFailure({
    code: "request_conflict",
    message:
      "This linked SEND key is already bound to another request or link. The original outcome is unchanged. Do not resend.",
  });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const links = yield* Links.PeerLinks;
  const peers = yield* Peers.PeerMcpClient;
  const hash = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Hex.encode), Effect.mapError(unavailable));

  // Registry credentials rotate, but a thread's retry namespace and creation time survive.
  // Hash the structured owner separately so even ambiguous historical wire keys fail closed.
  const identity = Effect.fn("LinkedSendOrigin.identity")(function* (
    { scope, caller }: Caller,
    clientRequestId: string,
  ) {
    const namespace = callerKeyNamespace(scope);
    const owner =
      caller === undefined
        ? ["client", scope.client?.sessionId]
        : ["thread", caller.id, DateTime.formatIso(caller.createdAt)];
    return {
      forwarded_key: forwardedRequestId(namespace, clientRequestId),
      owner_digest: yield* hash(
        canonicalJson([
          "jones.linked-send-origin/v1",
          scope.environmentId,
          namespace,
          owner,
          clientRequestId,
        ]),
      ),
    };
  });

  const read = Effect.fn("LinkedSendOrigin.read")(function* (key: string) {
    const [row] = yield* sql`SELECT * FROM jones_linked_send_origins WHERE forwarded_key = ${key}`;
    return row === undefined ? undefined : yield* decodeBinding(row);
  }, Effect.mapError(unavailable));

  const prepare = Effect.fn("LinkedSendOrigin.prepare")(function* (
    caller: Caller,
    clientRequestId: string,
    environmentId: EnvironmentId,
    generation: string,
    args: Record<string, unknown>,
  ) {
    const key = yield* identity(caller, clientRequestId);
    if (args.clientRequestId !== key.forwarded_key || typeof args.threadId !== "string")
      return yield* conflict();
    const binding = {
      ...key,
      destination_id: environmentId,
      thread_id: args.threadId,
      link_generation: generation,
      receipt_version: REMOTE_FOLLOW_UP_RECEIPT_VERSION,
      request_digest: yield* hash(canonicalSendArguments(args)),
      runtime_mode: caller.limits.runtimeMode,
      interaction_mode: caller.limits.interactionMode,
    };
    const check = (existing: typeof Binding.Type) =>
      existing.owner_digest === binding.owner_digest &&
      existing.destination_id === binding.destination_id &&
      existing.thread_id === binding.thread_id &&
      existing.link_generation === binding.link_generation &&
      existing.request_digest === binding.request_digest;

    // The initial read selects the retry path. Both kinds of reservation must
    // check ownership again in their write transaction after any peer probes.
    const recheck = Effect.gen(function* () {
      const existing = yield* read(key.forwarded_key);
      if (existing !== undefined && !check(existing)) return yield* conflict();
      return existing !== undefined;
    });
    const existing = yield* recheck.pipe(NodeSqliteClient.readOnly);
    const legacyFollowUpKey = forwardedRequestId(caller.scope.requestNamespace, clientRequestId);
    const bind = sql
      .withTransaction(
        Effect.gen(function* () {
          if (yield* recheck) return;
          if (
            caller.caller !== undefined &&
            (yield* findFollowUpOwner(
              sql,
              caller.scope.environmentId,
              caller.caller.id,
              key.forwarded_key,
              legacyFollowUpKey,
            )) !== undefined
          )
            return yield* conflict();
          yield* sql`INSERT INTO jones_linked_send_origins ${sql.insert(binding)}`;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: () => Effect.fail(unavailable()) }));
    return { existing, recheck, legacyFollowUpKey, requestDigest: binding.request_digest, bind };
  });

  const lookup = Effect.fn("LinkedSendOrigin.lookup")(
    function* (
      caller: Caller,
      input: LinkedSendReceiptInput,
    ): Effect.fn.Return<LinkedSendReceiptResult, OrchestratorMcpFailure> {
      const { environmentId, threadId, clientRequestId } = input;
      const key = yield* identity(caller, clientRequestId);
      const row = yield* read(key.forwarded_key).pipe(NodeSqliteClient.readOnly);
      if (
        row === undefined ||
        row.owner_digest !== key.owner_digest ||
        row.destination_id !== environmentId ||
        row.thread_id !== threadId
      )
        return unknown;

      // Rebuild only the authenticated identity, without sending a mutable display title.
      const origin: LinkedMessageOrigin = {
        schemaVersion: "t3.linked-message-origin/v1",
        environmentId: caller.scope.environmentId,
        ...(caller.caller === undefined ? {} : { thread: { threadId: caller.caller.id } }),
      };
      const { limits } = caller;
      const route = {
        environmentId,
        expectedGeneration: row.link_generation,
        recordLinkMetadata: false,
        origin,
        limits: {
          runtimeMode:
            runtimeModeRank(limits.runtimeMode) < runtimeModeRank(row.runtime_mode)
              ? limits.runtimeMode
              : row.runtime_mode,
          interactionMode:
            interactionModeRank(limits.interactionMode) < interactionModeRank(row.interaction_mode)
              ? limits.interactionMode
              : row.interaction_mode,
        },
      } as const;
      const { features } = yield* peers.call({
        ...route,
        tool: "orchestrator_capabilities",
        arguments: {},
        success: capabilities,
      });
      const linked = features.linkedSendReceiptVersion === LINKED_SEND_RECEIPT_VERSION;
      if (!linked && features.remoteFollowUpReceiptVersion !== row.receipt_version) return unknown;
      const receipt = yield* Peers.lookupSendReceipt(peers, {
        ...route,
        request: {
          threadId,
          clientRequestId: key.forwarded_key,
          requestDigest: row.request_digest,
          ...(linked ? { receiptVersion: LINKED_SEND_RECEIPT_VERSION } : {}),
        },
        success: linked ? LinkedSendPeerReceipt : OrchestratorMcpThreadSendReceiptLookupResult,
      });
      if (
        receipt.version !== (linked ? LINKED_SEND_RECEIPT_VERSION : row.receipt_version) ||
        receipt.environmentId !== environmentId ||
        receipt.threadId !== threadId ||
        receipt.clientRequestId !== key.forwarded_key ||
        receipt.requestDigest !== row.request_digest
      )
        return unknown;
      const current = yield* links
        .currentGeneration(environmentId)
        .pipe(Effect.mapError(unavailable));
      if (Option.isNone(current) || current.value !== row.link_generation) return unknown;
      // A v1 refusal covers one admission. An earlier ordinary SEND with the
      // same key could have bypassed screening and still commit after this read.
      if (linked && receipt.outcome === "rejected")
        return { outcome: "rejected", sent: null, notice: LINKED_SEND_REJECTION_NOTICE };
      if (receipt.outcome !== "accepted") return unknown;
      const { messageId, runId, status, delivery } = receipt.sent;
      return { outcome: "accepted", sent: { messageId, runId, status, delivery } };
    },
    Effect.orElseSucceed(() => unknown),
  );

  return { prepare, lookup };
});
