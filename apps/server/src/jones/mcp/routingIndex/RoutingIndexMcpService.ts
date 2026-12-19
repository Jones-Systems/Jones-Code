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
import * as Workstreams from "../../workstreams/personal/service.ts";
import { byRecency, rankThreads, type RoutingCandidate } from "./ranking.ts";
import { readOwnerExcerpts, readThreadMetadata } from "./reads.ts";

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
    readonly read: (
      input: RoutingIndexInput,
    ) => Effect.Effect<RoutingIndexResult, RoutingIndexError>;
  }
>()("t3/jones/mcp/routingIndex/RoutingIndexMcpService") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const workstreams = yield* Workstreams.PersonalWorkstreams;
  const sql = yield* SqlClient.SqlClient;
  const read = Effect.fn("RoutingIndexMcpService.read")(
    function* (input: RoutingIndexInput) {
      const cohort = (yield* threadManagement.listProjectThreads({
        projectId: input.projectId,
        includeSubagents: false,
      })).filter((thread) => thread.settledOverride !== "settled");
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
          lastNonTrivialOwnerExcerpt: null,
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
      const searching = !!input.query?.normalize("NFKC").trim();
      const matchingExcerpts = searching
        ? yield* readOwnerExcerpts(
            sql,
            filtered.map((t) => t.threadId),
          )
        : null;
      const { page, truncated } = rankThreads(
        matchingExcerpts === null
          ? filtered
          : filtered.map((t) => ({
              ...t,
              lastNonTrivialOwnerExcerpt: matchingExcerpts.get(t.threadId) ?? null,
            })),
        input,
      );
      const threadIds = page.map(({ candidate }) => candidate.threadId);
      const excerpts = matchingExcerpts ?? (yield* readOwnerExcerpts(sql, threadIds));
      const snapshot =
        threadIds.length === 0
          ? null
          : yield* threadManagement.getShellSnapshot({ location: "active", threadIds });
      const shells = new Map(snapshot?.threads.map((thread) => [thread.id, thread]));
      const threads = page.flatMap(({ candidate, matchReason }) => {
        const shell = shells.get(candidate.threadId);
        if (!shell) return [];
        const { workstreamDescription: _description, ...row } = candidate;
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
          },
        ];
      });
      return {
        threads,
        workstreams: [...directory.values()].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        ),
        totalUnsettled: filtered.length,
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
