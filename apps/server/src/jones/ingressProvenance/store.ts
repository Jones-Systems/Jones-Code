import { MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  type IngressChannel,
  IngressProvenance,
  type IngressTrustTier,
  type MessageOrigin,
  ingressTrustTierRank,
} from "@t3tools/contracts/jones/ingressProvenance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { IngressPrincipalKind } from "./principal.ts";

const ProvenanceJson = Schema.fromJsonString(IngressProvenance);
const decodeProvenance = Schema.decodeEffect(ProvenanceJson);
const encodeProvenance = Schema.encodeEffect(ProvenanceJson);
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface IngressRow {
  /** The queue command, or a seed key such as `scheduled-task:<id>`. */
  readonly commandId: string;
  readonly messageId: string | null;
  readonly threadId: string | null;
  readonly principalKind: IngressPrincipalKind;
  readonly provenance: IngressProvenance;
  readonly recordedAt: string;
}

export interface RunLineageRow {
  readonly runId: string;
  readonly threadId: string;
  readonly rootIngressId: string;
  readonly channel: IngressChannel;
  readonly trustTier: IngressTrustTier;
  readonly originLabel: string;
  readonly parentRunId: string | null;
  readonly viaTool: string | null;
  readonly recordedAt: string;
}

interface RawIngress {
  commandId: string;
  messageId: string | null;
  threadId: string | null;
  principalKind: IngressPrincipalKind;
  provenanceJson: string;
  recordedAt: string;
}

const toIngress = Effect.fn("IngressProvenanceStore.toIngress")(function* (row: RawIngress) {
  return {
    commandId: row.commandId,
    messageId: row.messageId,
    threadId: row.threadId,
    principalKind: row.principalKind,
    provenance: yield* decodeProvenance(row.provenanceJson),
    recordedAt: row.recordedAt,
  } satisfies IngressRow;
});

/** First write wins: a replayed command keeps the record its first delivery made. */
export const recordIngress = Effect.fn("IngressProvenanceStore.recordIngress")(function* (
  input: Omit<IngressRow, "recordedAt"> & { readonly recordedAt: string },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO jones_ingress_provenance
      (command_id, message_id, thread_id, channel, trust_tier, origin_label, principal_kind,
       provenance_json, recorded_at)
    VALUES (${input.commandId}, ${input.messageId}, ${input.threadId}, ${input.provenance.channel},
      ${input.provenance.trustTier}, ${input.provenance.originLabel}, ${input.principalKind},
      ${yield* encodeProvenance(input.provenance)}, ${input.recordedAt})
    ON CONFLICT (command_id) DO NOTHING
  `;
  return yield* readIngress(input.commandId);
});

export const readIngress = Effect.fn("IngressProvenanceStore.readIngress")(function* (
  commandId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<RawIngress>`
    SELECT command_id AS commandId, message_id AS messageId, thread_id AS threadId,
           principal_kind AS principalKind, provenance_json AS provenanceJson,
           recorded_at AS recordedAt
    FROM jones_ingress_provenance WHERE command_id = ${commandId}
  `;
  return row === undefined ? undefined : yield* toIngress(row);
});

export const readIngressByMessage = Effect.fn("IngressProvenanceStore.readIngressByMessage")(
  function* (messageId: string) {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<RawIngress>`
      SELECT command_id AS commandId, message_id AS messageId, thread_id AS threadId,
             principal_kind AS principalKind, provenance_json AS provenanceJson,
             recorded_at AS recordedAt
      FROM jones_ingress_provenance WHERE message_id = ${messageId}
      ORDER BY recorded_at ASC, command_id ASC LIMIT 1
    `;
    return row === undefined ? undefined : yield* toIngress(row);
  },
);

interface RawMessageOrigin {
  messageId: string;
  channel: IngressChannel;
  originLabel: string;
}

/**
 * First-recorded origin per message in a thread. Only public display fields are returned, keeping
 * voice transcripts and capture details out of general thread reads.
 */
export const readOriginsByThread = Effect.fn("IngressProvenanceStore.readOriginsByThread")(
  function* (threadId: string) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<RawMessageOrigin>`
      SELECT message_id AS messageId, channel, origin_label AS originLabel
      FROM jones_ingress_provenance
      WHERE thread_id = ${threadId} AND message_id IS NOT NULL
      ORDER BY recorded_at ASC, command_id ASC
    `;
    const seen = new Set<string>();
    const origins: Array<MessageOrigin> = [];
    for (const row of rows) {
      if (seen.has(row.messageId)) continue;
      seen.add(row.messageId);
      origins.push({
        messageId: MessageId.make(row.messageId),
        channel: row.channel,
        originLabel: row.originLabel,
      });
    }
    return origins;
  },
);

export const readRunLineage = Effect.fn("IngressProvenanceStore.readRunLineage")(function* (
  runId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<RunLineageRow>`
    SELECT run_id AS runId, thread_id AS threadId, root_ingress_id AS rootIngressId, channel,
           trust_tier AS trustTier, origin_label AS originLabel, parent_run_id AS parentRunId,
           via_tool AS viaTool, recorded_at AS recordedAt
    FROM jones_run_lineage WHERE run_id = ${runId}
  `;
  return row;
});

/**
 * The channel each run's instruction came in by, in the order `lineageForRun` looks: the lineage
 * recorded for the run, then its message's ingress, then the seed of the task that sent it.
 */
export const readRunChannels = Effect.fn("IngressProvenanceStore.readRunChannels")(function* (
  runIds: ReadonlyArray<RunId>,
  taskSeedPrefix: string,
) {
  if (runIds.length === 0) return new Map<RunId, IngressChannel>();
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ runId: RunId; channel: IngressChannel | null }>`
    SELECT asked.value AS runId, COALESCE(
      (SELECT channel FROM jones_run_lineage WHERE run_id = asked.value),
      (SELECT channel FROM jones_ingress_provenance
        WHERE message_id = json_extract(run.payload_json, '$.userMessageId')
        ORDER BY recorded_at ASC, command_id ASC LIMIT 1),
      (SELECT seed.channel FROM orchestration_v2_projection_messages message
        JOIN jones_ingress_provenance seed
          ON seed.command_id = ${taskSeedPrefix} || json_extract(message.payload_json, '$.scheduledTaskId')
        WHERE message.message_id = json_extract(run.payload_json, '$.userMessageId'))
    ) AS channel
    FROM json_each(${encodeIds(runIds)}) asked
    LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = asked.value
  `.pipe(NodeSqliteClient.readOnly);
  return new Map(rows.flatMap((row) => (row.channel === null ? [] : [[row.runId, row.channel]])));
});

/**
 * A run reached by two tainted paths keeps the weaker tier. The row is only ever lowered, so a
 * later clean-looking path cannot launder a run that a tainted one already reached.
 */
export const recordRunLineage = Effect.fn("IngressProvenanceStore.recordRunLineage")(function* (
  input: RunLineageRow,
) {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* readRunLineage(input.runId);
  if (
    existing !== undefined &&
    ingressTrustTierRank(existing.trustTier) <= ingressTrustTierRank(input.trustTier)
  )
    return existing;
  yield* sql`
    INSERT INTO jones_run_lineage
      (run_id, thread_id, root_ingress_id, channel, trust_tier, origin_label, parent_run_id,
       via_tool, recorded_at)
    VALUES (${input.runId}, ${input.threadId}, ${input.rootIngressId}, ${input.channel},
      ${input.trustTier}, ${input.originLabel}, ${input.parentRunId}, ${input.viaTool},
      ${input.recordedAt})
    ON CONFLICT (run_id) DO UPDATE SET
      root_ingress_id = excluded.root_ingress_id, channel = excluded.channel,
      trust_tier = excluded.trust_tier, origin_label = excluded.origin_label,
      parent_run_id = excluded.parent_run_id, via_tool = excluded.via_tool,
      recorded_at = excluded.recorded_at
  `;
  return input;
});
