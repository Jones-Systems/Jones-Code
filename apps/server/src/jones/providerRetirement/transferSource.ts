import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { runtimeBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import type * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import { readEventLogPrunedThrough } from "../persistence/EventLogPruneBoundary.ts";
import { ACCOUNT_CONTINUED, SELECTION_CHANGED } from "./accountTransferRetirement.ts";

/**
 * The writers a detach was accepted for. The session key can already belong to a newer runtime
 * when the detach runs, and the projection then describes that runtime, so a detach that only
 * read the projection would validate the newer one against itself.
 * Undefined when nothing recorded them; the detach then uses what it finds.
 */
export const CurrentTransferSource = Context.Reference<
  ReadonlyArray<ProviderRuntimeBinding> | undefined
>("jones/providerRetirement/CurrentTransferSource", { defaultValue: () => undefined });

const sameBinding = Schema.toEquivalence(ProviderRuntimeBinding);

/** Whether a writer the detach was accepted for has since been replaced on the same session. */
export function transferSourceReplaced(
  originals: ReadonlyArray<ProviderRuntimeBinding> | undefined,
  selected: ReadonlyArray<ProviderRuntimeBinding>,
): boolean {
  return (
    originals?.some((original) => {
      const current = selected.find((row) => row.providerThreadId === original.providerThreadId);
      return current !== undefined && !sameBinding(original, current);
    }) === true
  );
}

const recordedBinding = (thread: OrchestrationV2ProviderThread) => {
  const generation = thread.runtimeIdentity?.runtimeGeneration;
  return generation === undefined ? undefined : runtimeBinding(thread, generation);
};

/** A session can hold a newer agent by the time a start releases it; only the admitted ones may go. */
export const provideCapturedSources = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  _run: OrchestrationV2Run,
  _provider: OrchestrationV2ProviderThread,
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
) =>
  Effect.provideService(
    effect,
    CurrentTransferSource,
    projection.providerThreads.flatMap((writer) => recordedBinding(writer) ?? []),
  );

const decodeRecorded = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ sequence: Schema.Int, binding: Schema.fromJsonString(ProviderRuntimeBinding) }),
  ),
);

/** Reads what a switch's detach was accepted for: its recorded handoff, or the history it followed. */
export const readTransferSource = Effect.fn("jones.readTransferSource")(
  function* (
    effect: Pick<Outbox.OrchestrationEffectV2, "commandId" | "threadId" | "request">,
    receipts: Pick<Receipts.CommandReceiptStoreV2Shape, "getByCommandId">,
    database: Option.Option<SqlClient.SqlClient>,
  ) {
    const { request } = effect;
    if (request.type !== "provider-session.detach") return undefined;
    if (request.handoffProviderThread !== undefined) {
      const binding = recordedBinding(request.handoffProviderThread);
      return binding === undefined ? undefined : [binding];
    }
    // Other detaches, such as an archive, end whatever agent the session holds.
    if (
      request.revokeMcpCredential === true ||
      (request.detail !== SELECTION_CHANGED && request.detail !== ACCOUNT_CONTINUED)
    )
      return undefined;
    const receipt = Option.getOrUndefined(yield* receipts.getByCommandId(effect.commandId));
    if (receipt?.status !== "accepted" || Option.isNone(database)) return undefined;
    const sql = database.value;
    // The session's latest recorded writer when the command was accepted.
    const rows = yield* sql`
      SELECT sequence, json_object(
               'threadId', json_extract(payload_json, '$.appThreadId'),
               'providerThreadId', json_extract(payload_json, '$.id'),
               'providerSessionId', json_extract(payload_json, '$.providerSessionId'),
               'providerInstanceId', json_extract(payload_json, '$.providerInstanceId'),
               'driver', json_extract(payload_json, '$.driver'),
               'nativeThreadId', json_extract(payload_json, '$.nativeThreadRef.nativeId'),
               'runtimeGeneration', json_extract(payload_json, '$.runtimeIdentity.runtimeGeneration')
             ) AS "binding"
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${effect.threadId}
        AND event_type = 'provider-thread.updated'
        AND sequence <= ${receipt.resultSequence}
        AND json_extract(payload_json, '$.providerSessionId') = ${request.providerSessionId}
        AND json_extract(payload_json, '$.appThreadId') = ${effect.threadId}
        AND json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
        AND json_extract(payload_json, '$.runtimeIdentity.runtimeGeneration') IS NOT NULL
      ORDER BY sequence DESC
      LIMIT 1
    `;
    const recorded = (yield* decodeRecorded(rows))[0];
    // Pruning publishes its boundary before deleting, so read it last: at or below it, a newer
    // writer may be gone and this row may not be the one the command saw.
    if (recorded === undefined || recorded.sequence <= (yield* readEventLogPrunedThrough(sql)))
      return undefined;
    return [recorded.binding];
  },
  // Without the record the detach behaves as it did before this check existed.
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the accepted source of a provider detach", { cause }).pipe(
      Effect.as(undefined),
    ),
  ),
);
