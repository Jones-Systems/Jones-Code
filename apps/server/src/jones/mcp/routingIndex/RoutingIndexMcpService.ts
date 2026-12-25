import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RoutingIndexInput, RoutingIndexResult } from "@t3tools/contracts/jones/routingIndex";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/jones/threadAttention";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { readSlot } from "../../dispatcher/slotStore.ts";
import * as Workstreams from "../../workstreams/personal/service.ts";
import { byRecency, matchesWorkstream, rankThreads, type RoutingCandidate } from "./ranking.ts";
import { LOOKUP_THREADS, readLookupText, readOwnerExcerpts, readThreadMetadata } from "./reads.ts";

class RoutingIndexError extends Schema.TaggedError<RoutingIndexError>()("RoutingIndexError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Unable to read the routing index.";
  }
}

export class RoutingIndexMcpService extends Context.Service<
  RoutingIndexMcpService,
  {
    /** Neither `callingThreadId` nor a Dispatcher's own thread is ever a destination. */
    readonly read: (
      input: RoutingIndexInput,
      callingThreadId?: ThreadId,
    ) => Effect.Effect<RoutingIndexResult, RoutingIndexError>;
  }
>()("t3/jones/mcp/routingIndex/RoutingIndexMcpService") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const workstreams = yield* Workstreams.PersonalWorkstreams;
  const sql = yield* SqlClient.SqlClient;
  const read = Effect.fn("RoutingIndexMcpService.read")(
    function* (input: RoutingIndexInput, callingThreadId?: ThreadId) {
      const query = input.query?.normalize("NFKC").trim();
      const slot = yield* readSlot().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const callers = new Set([callingThreadId, slot.binding?.threadId, slot.previousThreadId]);
      // Settled threads answer a search, but would bury the open ones in a plain listing.
      const cohort = (yield* threadManagement.listProjectThreads({
        projectId: input.projectId,
        includeSubagents: false,
      })).filter(
        (thread) =>
          !callers.has(thread.id) &&
          !thread.id.startsWith("dispatcher:") &&
          (query || thread.settledOverride !== "settled"),
      );
      const definitions = (yield* workstreams.readDefinitions()).filter(
        (w) => w.deletedAt === null,
      );
      const definitionsById = new Map(definitions.map((w) => [w.id, w]));
      const metadata = new Map(
        (yield* readThreadMetadata(
          sql,
          cohort.map(({ id }) => id),
        )).map((row) => [row.threadId, row]),
      );
      const candidates = cohort.map((thread): RoutingCandidate => {
        const row = metadata.get(thread.id);
        const workstream = row?.workstreamId ? definitionsById.get(row.workstreamId) : undefined;
        return {
          threadId: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          updatedAt: DateTime.formatIso(thread.updatedAt),
          branch: row?.branch ?? null,
          projectTitle: row?.projectTitle ?? null,
          workstreamId: workstream?.id ?? null,
          workstreamName: workstream?.name ?? null,
          workstreamDescription: workstream?.description ?? null,
          settled: thread.settledOverride === "settled",
          lookupText: null,
        };
      });
      const directory = new Map(
        definitions
          .filter((w) => w.lifecycle === "active")
          .map((w) => [
            w.id,
            {
              id: w.id,
              name: w.name,
              description: w.description ?? null,
              unsettledCount: 0,
              recentTitles: [] as string[],
            },
          ]),
      );
      for (const candidate of candidates.toSorted(byRecency)) {
        if (candidate.settled) continue;
        const entry =
          candidate.workstreamId === null ? undefined : directory.get(candidate.workstreamId);
        if (!entry) continue;
        entry.unsettledCount++;
        if (entry.recentTitles.length < 5) entry.recentTitles.push(candidate.title);
      }
      const since =
        input.updatedSince === undefined
          ? -Infinity
          : DateTime.toEpochMillis(DateTime.makeUnsafe(input.updatedSince));
      const filtered = candidates.filter(
        (thread) =>
          (input.workstreamId === undefined || thread.workstreamId === input.workstreamId) &&
          DateTime.toEpochMillis(DateTime.makeUnsafe(thread.updatedAt)) >= since,
      );
      const lookupText = query
        ? yield* readLookupText(
            sql,
            filtered
              .toSorted((a, b) => Number(a.settled) - Number(b.settled) || byRecency(a, b))
              .slice(0, LOOKUP_THREADS)
              .map((thread) => thread.threadId),
          )
        : null;
      const { page, truncated } = rankThreads(
        lookupText === null
          ? filtered
          : filtered.map((thread) => ({
              ...thread,
              lookupText: lookupText.get(thread.threadId) ?? null,
            })),
        input,
      );
      const threadIds = page.map(({ candidate }) => candidate.threadId);
      const excerpts = yield* readOwnerExcerpts(sql, threadIds);
      const snapshot =
        threadIds.length === 0
          ? null
          : yield* threadManagement.getShellSnapshot({ location: "active", threadIds });
      const shells = new Map(snapshot?.threads.map((thread) => [thread.id, thread]));
      const threads = page.flatMap(({ candidate, matchReason }) => {
        const shell = shells.get(candidate.threadId);
        if (!shell) return [];
        const {
          workstreamDescription: _description,
          lookupText: _lookupText,
          settled,
          ...row
        } = candidate;
        const status =
          shell.activityRunStatus ??
          (shell.status !== "failed" &&
          backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
            ? "waiting"
            : shell.status);
        return [
          {
            ...row,
            status,
            matchReason,
            createdAt: DateTime.formatIso(shell.createdAt),
            lastNonTrivialOwnerExcerpt: excerpts.get(row.threadId) ?? null,
            ...(settled ? { settled } : {}),
          },
        ];
      });
      const held = new Set(threads.map((thread) => thread.workstreamId));
      return {
        threads,
        workstreams: [...directory.values()]
          .filter(
            (workstream) =>
              !query ||
              input.includeAll ||
              held.has(workstream.id) ||
              workstream.id === input.workstreamId ||
              matchesWorkstream(query, workstream),
          )
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        ...(query ? { settledSearched: true as const } : {}),
        totalUnsettled: filtered.filter((thread) => !thread.settled).length,
        returnedCount: threads.length,
        truncated,
      };
    },
    (body) =>
      NodeSqliteClient.readOnly(sql.withTransaction(body)).pipe(
        Effect.mapError((cause) => new RoutingIndexError({ cause })),
      ),
  );
  return RoutingIndexMcpService.of({ read });
});

export const layer = Layer.effect(RoutingIndexMcpService, make);
