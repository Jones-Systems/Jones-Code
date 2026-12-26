import type { CommandId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Receipts from "../../../orchestration-v2/CommandReceiptStore.ts";
import { unavailable, type Caller } from "../../../mcp/threadAccess.ts";
import { ownsLaunch } from "../../linkedThreads/repository.ts";
import { launchCallerKeyNamespace, legacyLaunchKeyNamespaces } from "../callerKeyNamespace.ts";
import { clientLaunchIds } from "./ClientLaunchIdentity.ts";

export interface Claim {
  readonly thread_id: string;
  readonly request_digest: string;
  readonly message_requested: number;
  readonly auto_admission: string | null;
}

export const fenceReason = "jones-client-launch:v1:fenced";
export const readClaim = Effect.fn("ClientLaunchService.readClaim")(function* (
  commandId: CommandId,
) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<Claim>`SELECT thread_id, request_digest, message_requested, auto_admission
    FROM jones_mcp_client_launch_requests WHERE command_id = ${commandId}`)[0];
}, Effect.mapError(unavailable));
export const readReceipt = (commandId: CommandId) =>
  Receipts.CommandReceiptStoreV2.pipe(
    Effect.flatMap((receipts) => receipts.getByCommandId(commandId)),
    Effect.mapError(unavailable),
    Effect.map(Option.getOrUndefined),
  );

const isExplicitFence = (
  receipt: Receipts.CommandReceiptV2 | undefined,
  ids: ReturnType<typeof clientLaunchIds>,
): receipt is Receipts.CommandReceiptV2 =>
  receipt?.status === "rejected" &&
  receipt.error === fenceReason &&
  receipt.threadId === ids.threadId &&
  receipt.commandType === "thread.create";

const ownsLegacyFence = Effect.fn("jones.clientLaunch.ownsLegacyFence")(function* (
  caller: NonNullable<Caller["caller"]>,
  namespace: string,
  receipt: Receipts.CommandReceiptV2,
) {
  if (DateTime.isGreaterThan(caller.createdAt, receipt.acceptedAt)) return false;
  const suffix = ":subagent";
  const alternateId =
    namespace === `thread:${caller.id}`
      ? caller.id.slice(0, -suffix.length)
      : `${caller.id}${suffix}`;
  const sql = yield* SqlClient.SqlClient;
  // Include deleted thread projections when checking who could have written the fence.
  const [alternate] = yield* sql`SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = ${alternateId} AND created_at <= ${DateTime.formatIso(receipt.acceptedAt)}`.pipe(
    Effect.mapError(unavailable),
  );
  if (alternate !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "request_conflict",
      message: "The launch key cannot be safely attributed to this caller.",
    });
  return true;
});

/** Called inside linked launch preparation's writer transaction. */
export const assertUnfenced = Effect.fn("jones.clientLaunch.assertUnfenced")(function* (
  { scope, caller }: Caller,
  clientRequestId: string,
) {
  const fenced = () =>
    new OrchestratorMcpFailure({
      code: "launch_fenced",
      message: "This launch key has an explicit local fence. No linked launch was sent.",
    });
  const primary = clientLaunchIds(launchCallerKeyNamespace(scope), clientRequestId);
  if (isExplicitFence(yield* readReceipt(primary.commandId), primary)) return yield* fenced();
  if (caller === undefined) return;
  const origin = { environmentId: scope.environmentId, threadId: caller.id };
  for (const namespace of legacyLaunchKeyNamespaces(scope)) {
    const ids = clientLaunchIds(namespace, clientRequestId);
    const receipt = yield* readReceipt(ids.commandId);
    if (!isExplicitFence(receipt, ids)) continue;
    const owns =
      (yield* readClaim(ids.commandId)) !== undefined
        ? yield* ownsLaunch(origin, ids.threadId, ids.commandId).pipe(Effect.mapError(unavailable))
        : yield* ownsLegacyFence(caller, namespace, receipt);
    if (owns) return yield* fenced();
  }
});

/**
 * Legacy spellings can name two callers. A claim has a launch link. A bare
 * historical fence has only its timestamp, so it can be attributed only when
 * the other possible caller did not exist at the time.
 */
export const owningNamespace = Effect.fn("jones.clientLaunch.owningNamespace")(function* (
  { scope, caller }: Caller,
  clientRequestId: string,
) {
  const primary = launchCallerKeyNamespace(scope);
  const aliases = legacyLaunchKeyNamespaces(scope);
  if (scope.thread === undefined || aliases.length === 0) return primary;
  const { commandId } = clientLaunchIds(primary, clientRequestId);
  if ((yield* readReceipt(commandId)) !== undefined || (yield* readClaim(commandId)) !== undefined)
    return primary;
  const origin = { environmentId: scope.environmentId, threadId: scope.thread.threadId };
  for (const namespace of aliases) {
    const ids = clientLaunchIds(namespace, clientRequestId);
    const claim = yield* readClaim(ids.commandId);
    if (claim !== undefined) {
      if (yield* ownsLaunch(origin, ids.threadId, ids.commandId).pipe(Effect.mapError(unavailable)))
        return namespace;
      continue;
    }
    const receipt = yield* readReceipt(ids.commandId);
    if (
      caller !== undefined &&
      isExplicitFence(receipt, ids) &&
      (yield* ownsLegacyFence(caller, namespace, receipt))
    )
      return namespace;
  }
  return primary;
});
