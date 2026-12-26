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
import {
  LOOKUP_THREADS,
  readLookupText,
  readOwnerExcerpts,
  readRoutingIndexThreads,
} from "./reads.ts";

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

const isOrderedByRecency = (candidates: ReadonlyArray<RoutingCandidate>): boolean => {
  for (let i = 1; i < candidates.length; i++) {
    if (byRecency(candidates[i - 1]!, candidates[i]!) > 0) return false;
  }
  return true;
};

const selectLookupThreadIds = (filtered: ReadonlyArray<RoutingCandidate>): Array<ThreadId> => {
  const ids: Array<ThreadId> = [];
  for (const thread of filtered) {
    if (!thread.settled) {
      ids.push(thread.threadId);
      if (ids.length >= LOOKUP_THREADS) return ids;
    }
  }
  for (const thread of filtered) {
    if (thread.settled) {
      ids.push(thread.threadId);
      if (ids.length >= LOOKUP_THREADS) return ids;
    }
  }
  return ids;
};

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const workstreams = yield* Workstreams.PersonalWorkstreams;
  const sql = yield* SqlClient.SqlClient;
  const read = Effect.fn("RoutingIndexMcpService.read")(
    function* (input: RoutingIndexInput, callingThreadId?: ThreadId) {
      const query = input.query?.normalize("NFKC").trim();
      const slot = yield* readSlot().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const excludeThreadIds = Array.from(
        new Set(
          [callingThreadId, slot.binding?.threadId, slot.previousThreadId].filter(
            (id): id is ThreadId => id !== undefined && id !== null,
          ),
        ),
      );
      // Settled threads answer a search, but would bury the open ones in a plain listing.
      const rows = yield* readRoutingIndexThreads(sql, {
        projectId: input.projectId,
        includeSettled: Boolean(query),
        excludeThreadIds,
      });
      const definitions = (yield* workstreams.readDefinitions()).filter(
        (w) => w.deletedAt === null,
      );
      const definitionsById = new Map(definitions.map((w) => [w.id, w]));
      const rawCandidates = rows.map((row): RoutingCandidate => {
        const workstream = row.workstreamId ? definitionsById.get(row.workstreamId) : undefined;
        return {
          threadId: row.threadId,
          projectId: row.projectId,
          title: row.title,
          updatedAt: row.updatedAt,
          branch: row.branch,
          projectTitle: row.projectTitle,
          workstreamId: workstream?.id ?? null,
          workstreamName: workstream?.name ?? null,
          workstreamDescription: workstream?.description ?? null,
          settled: row.settled,
          lookupText: null,
        };
      });
      const candidates = isOrderedByRecency(rawCandidates)
        ? rawCandidates
        : rawCandidates.toSorted(byRecency);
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
      for (const candidate of candidates) {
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
      const { page, truncated } = query
        ? rankThreads(
            yield* readLookupText(sql, selectLookupThreadIds(filtered)).pipe(
              Effect.map((lookupText) =>
                filtered.map((thread) => ({
                  ...thread,
                  lookupText: lookupText.get(thread.threadId) ?? null,
                })),
              ),
            ),
            input,
          )
        : (() => {
            const limit = input.limit ?? 8;
            return {
              page: filtered.slice(0, limit).map((candidate) => ({
                candidate,
                score: 0,
                matchReason: "recent" as const,
              })),
              truncated: filtered.length > limit,
            };
          })();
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
