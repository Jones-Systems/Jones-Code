import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  NativeInvocationContext,
  OrganizationThreadMetadata,
  OrganizationThreadMetadataPage,
} from "@t3tools/contracts/jones/organizationMetadata";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as SqlClient from "effect/sql/SqlClient";
import { APP_IDENTITY } from "../../runtimeIdentity/AppIdentity.ts";
import { ServerConfig } from "../../../config.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";

export class OrganizationMetadataError extends Schema.TaggedError<OrganizationMetadataError>()(
  "OrganizationMetadataError",
  {
    reason: Schema.Literals(["local-operation-failed", "snapshot-sequence-changed"]),
    expectedSnapshotSequence: Schema.optional(Schema.Number),
    snapshotSequence: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return this.reason === "snapshot-sequence-changed"
      ? "Thread metadata snapshot changed; restart pagination."
      : "Unable to read local thread metadata.";
  }
}
export interface MetadataPageInput {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly expectedSnapshotSequence?: number | undefined;
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  readonly pinned?: boolean | undefined;
}
export class OrganizationMetadataMcpService extends Context.Service<
  OrganizationMetadataMcpService,
  {
    readonly getInvocationContext: (caller: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<NativeInvocationContext>;
    readonly listThreadMetadata: (
      environmentId: EnvironmentId,
      input: MetadataPageInput,
    ) => Effect.Effect<OrganizationThreadMetadataPage, OrganizationMetadataError>;
  }
>()("t3/jones/mcp/organizationMetadata/OrganizationMetadataMcpService") {}

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);
const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const compiledIs1 = Schema.is(ProviderRequestKind);

const organizationThreadMetadata = (
  thread: OrchestrationV2ThreadShell,
): OrganizationThreadMetadata => ({
  threadId: thread.id,
  title: thread.title.slice(0, 512),
  projectId: thread.projectId,
  pinnedAt: iso(thread.pinnedAt),
  pinOrderKey: thread.pinOrderKey ?? null,
  activeOrderKey: thread.activeOrderKey ?? null,
  snoozedUntil: iso(thread.snoozedUntil),
  settledOverride: thread.settledOverride,
  settledAt: iso(thread.settledAt),
  archivedAt: iso(thread.archivedAt),
  createdAt: DateTime.formatIso(thread.createdAt),
  projectionUpdatedAt: DateTime.formatIso(thread.updatedAt),
  latestUserMessageAt: iso(thread.latestUserMessageAt),
  latestRunId: thread.latestRunId,
  activeRunId: thread.activeRunId,
  status: thread.status,
  latestRunRequestedAt: iso(thread.latestRunRequestedAt),
  latestRunStartedAt: iso(thread.latestRunStartedAt),
  latestRunCompletedAt: iso(thread.latestRunCompletedAt),
  hasPendingApprovals: compiledIs1(thread.pendingRuntimeRequest?.kind),
  hasPendingUserInput: thread.pendingRuntimeRequest?.kind === "user_input",
  hasActionableProposedPlan: thread.hasActionableProposedPlan,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshots = yield* ThreadManagementService;
  const config = yield* ServerConfig;
  const server = yield* HttpServer.HttpServer;

  const readCandidateIds = Effect.fn("OrganizationMetadataMcpService.readCandidateIds")(function* ({
    threadIds,
    pinned,
  }: MetadataPageInput) {
    if (threadIds?.length === 0 && pinned !== true) return [];
    const filters = [];
    if (pinned === true) {
      // Malformed JSON rows cannot have pin membership established, so surface them to fail closed.
      filters.push(
        sql`(NOT json_valid(t.payload_json) OR CASE WHEN json_valid(t.payload_json)
          THEN json_extract(t.payload_json, '$.pinnedAt') END IS NOT NULL)`,
      );
    }
    if (threadIds !== undefined && threadIds.length > 0) {
      filters.push(sql`t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`);
    }
    const rows = yield* sql<{
      readonly thread_id: unknown;
      readonly malformed_pin_json: number;
    }>`
      SELECT
        t.thread_id,
        ${pinned === true ? sql`CASE WHEN NOT json_valid(t.payload_json) THEN 1 ELSE 0 END` : sql`0`} AS malformed_pin_json
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
      ${filters.length === 0 ? sql`` : sql`AND ${sql.or(filters)}`}
      -- Preserve active-first, updated_at, binary-ID tie order before stable locale sorting.
      ORDER BY (t.archived_at IS NOT NULL) ASC, t.updated_at ASC, t.thread_id ASC
    `;
    const candidateIds: ThreadId[] = [];
    for (const row of rows) {
      if (row.malformed_pin_json !== 0 || typeof row.thread_id !== "string") {
        return yield* new OrganizationMetadataError({ reason: "local-operation-failed" });
      }
      candidateIds.push(ThreadId.make(row.thread_id));
    }
    // Page boundaries follow JS locale ordering, which differs from SQLite BINARY.
    return candidateIds.toSorted((a, b) => a.localeCompare(b));
  });

  const readPage = Effect.fn("OrganizationMetadataMcpService.readPage")(
    function* (input: MetadataPageInput) {
      // Fix the WAL snapshot before selecting active and archived IDs and reading their shells.
      const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      `;
      const snapshotSequence = rows[0]?.snapshot_sequence ?? 0;
      if (
        input.expectedSnapshotSequence !== undefined &&
        input.expectedSnapshotSequence !== snapshotSequence
      ) {
        return yield* new OrganizationMetadataError({
          reason: "snapshot-sequence-changed",
          expectedSnapshotSequence: input.expectedSnapshotSequence,
          snapshotSequence,
        });
      }
      const ids = yield* readCandidateIds(input);
      const start = input.offset ?? 0;
      const end = start + (input.limit ?? 50);
      const pageIds = ids.slice(start, end);
      const decode =
        pageIds.length === 0
          ? undefined
          : yield* snapshots.readShellSnapshot({ threadIds: pageIds });
      return { snapshotSequence, pageIds, nextOffset: end < ids.length ? end : null, decode };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
  );

  return OrganizationMetadataMcpService.of({
    getInvocationContext: Effect.fn("OrganizationMetadataMcpService.getInvocationContext")(
      // oxlint-disable-next-line eslint/require-yield -- legacy Jones generator keeps the Effect.gen shape
      function* (caller) {
        const { address } = server;
        let loopbackOrigin: string | null = null;
        if (
          NetAddress.isInetAddress(address) &&
          address.port > 0 &&
          (!NetAddress.isInetAddressV6(address) || address.scopeId === 0) &&
          (NetAddress.isLoopback(address.address) || NetAddress.isUnspecified(address.address))
        ) {
          const host = NetAddress.isUnspecified(address.address)
            ? NetAddress.isIpv4Address(address.address)
              ? NetAddress.ipv4Loopback
              : NetAddress.ipv6Loopback
            : address.address;
          loopbackOrigin = `http://${NetAddress.formatUrlHost(host)}:${address.port}`;
        }
        return {
          environmentId: caller.environmentId,
          threadId: caller.threadId,
          effectiveBaseDir: config.baseDir,
          loopbackOrigin,
          serverVersion: APP_IDENTITY.version,
          appIdentity: APP_IDENTITY,
          serverGeneration: null,
        };
      },
    ),
    listThreadMetadata: Effect.fn("OrganizationMetadataMcpService.listThreadMetadata")(
      function* (environmentId, input) {
        const { snapshotSequence, pageIds, nextOffset, decode } = yield* readPage(input);
        const threads: OrganizationThreadMetadata[] = [];
        if (decode !== undefined) {
          const snapshot = yield* decode;
          const byId = new Map(
            [...snapshot.threads, ...snapshot.archivedThreads]
              .filter((thread) => thread.deletedAt === null)
              .map((thread) => [thread.id, thread]),
          );
          for (const id of pageIds) {
            const thread = byId.get(id);
            if (thread === undefined) {
              return yield* new OrganizationMetadataError({ reason: "local-operation-failed" });
            }
            threads.push(organizationThreadMetadata(thread));
          }
        }
        return {
          environmentId,
          snapshotSequence,
          observedAt: DateTime.formatIso(yield* DateTime.now),
          threads,
          nextOffset,
        };
      },
      Effect.mapError((error) =>
        error._tag === "OrganizationMetadataError"
          ? error
          : new OrganizationMetadataError({ reason: "local-operation-failed" }),
      ),
    ),
  });
});
export const layer = Layer.effect(OrganizationMetadataMcpService, make);
