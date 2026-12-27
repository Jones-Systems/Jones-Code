import { MAX_THREAD_TOOL_ID_LENGTH } from "@t3tools/contracts/jones/threadToolIds";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkDiffInput,
  WorkDiffResult,
  WorkReadInput,
  WorkReadResult,
  WorkStatusInput,
  WorkStatusResult,
  WorkspaceSnapshotInput,
} from "@t3tools/contracts/jones/workspaceInspection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { protectedRoots } from "./disclosure.ts";
import { makeBoundedGit } from "./git.ts";
import { diff, InspectionInputError, read, status } from "./inspect.ts";
import { exportSnapshot, type SnapshotPackage } from "./snapshotExport.ts";
import { type ExcludedCheckout, resolveWorktrees, type ThreadCheckout } from "./worktrees.ts";

const MAX_THREADS = 128;
const REQUEST_MS = 12_000;
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Workspace inspection is unavailable on this environment.",
  });
const missingThread = () =>
  new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: "The requested thread is unavailable on this environment.",
  });
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly worktree_path: unknown;
  readonly root_thread_id: string | null;
  readonly link_session_id: string | null;
  readonly adopted: number | null;
}

export class WorkspaceInspection extends Context.Service<
  WorkspaceInspection,
  {
    readonly status: (
      scope: McpInvocationScope,
      input: WorkStatusInput,
    ) => Effect.Effect<WorkStatusResult, OrchestratorMcpFailure>;
    readonly diff: (
      scope: McpInvocationScope,
      input: WorkDiffInput,
    ) => Effect.Effect<WorkDiffResult, OrchestratorMcpFailure>;
    readonly read: (
      scope: McpInvocationScope,
      input: WorkReadInput,
    ) => Effect.Effect<WorkReadResult, OrchestratorMcpFailure>;
    readonly exportSnapshot: (
      scope: McpInvocationScope,
      input: WorkspaceSnapshotInput,
    ) => Effect.Effect<SnapshotPackage, OrchestratorMcpFailure>;
  }
>()("t3/jones/workspaceInspection/WorkspaceInspection") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const grants = makePeerLinkSourceReadGrants(sql);
  const gate = yield* Semaphore.make(2);
  const protectedPaths = [config.stateDir, config.secretsDir, config.authorityStateDir];

  const thread = Effect.fn("WorkspaceInspection.thread")(function* (id: ThreadId) {
    const [row] = yield* sql<ThreadRow>`
      SELECT thread_id, project_id, json_extract(payload_json, '$.worktreePath') AS worktree_path,
        json_extract(payload_json, '$.lineage.rootThreadId') AS root_thread_id,
        json_extract(payload_json, '$.linkOrigin.sessionId') AS link_session_id,
        json_extract(payload_json, '$.linkOrigin.adopted') AS adopted
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${id} AND deleted_at IS NULL AND json_valid(payload_json)`;
    return row ?? null;
  }, Effect.mapError(unavailable));

  const authorize = Effect.fn("WorkspaceInspection.authorize")(function* (
    scope: McpInvocationScope,
    projectId?: ProjectId,
  ) {
    if (scope.client !== undefined && scope.client.linked !== true)
      return yield* denied(
        "Workspace inspection requires a local thread or an opted-in peer link.",
      );
    if (scope.client === undefined && scope.thread === undefined)
      return yield* denied(
        "Workspace inspection requires a local thread or an opted-in peer link.",
      );
    const caller = scope.thread === undefined ? null : yield* thread(scope.thread.threadId);
    if (scope.thread !== undefined && caller === null) return yield* missingThread();
    // A provider running on this host for a peer retains the original link's
    // limits, including after that link has expired or been revoked.
    const id = scope.client?.sessionId ?? (caller?.adopted === 1 ? null : caller?.link_session_id);
    if (id === null || id === undefined) return;
    if (scope.linkedEnvironments === false)
      return yield* denied("Linked Environments is disabled on the receiving environment.");
    const grant = yield* grants.get(AuthSessionId.make(id)).pipe(Effect.mapError(unavailable));
    if (grant?.enabled !== true)
      return yield* denied("This inbound peer link has no active worktree reading grant.");
    if (projectId !== undefined && grant.excludedProjectIds.includes(projectId))
      return yield* denied("This project is excluded from the worktree reading grant.");
  });

  const ownership = Effect.fn("WorkspaceInspection.ownership")(function* (
    scope: McpInvocationScope,
    id: ThreadId,
  ) {
    yield* authorize(scope);
    const root = yield* thread(id);
    if (root === null) return yield* missingThread();
    const projectId = ProjectId.make(root.project_id);
    yield* authorize(scope, projectId);
    const [project] = yield* sql<{ workspace_root: string }>`
      SELECT workspace_root FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL`.pipe(Effect.mapError(unavailable));
    if (project === undefined) return yield* missingThread();

    // Match the upstream root expression index, then walk actual parent edges.
    // Other root-family members, such as side chats, never extend the scope.
    const family = yield* sql<ThreadRow & { parent_id: string }>`
      SELECT thread_id, project_id, json_extract(payload_json, '$.worktreePath') AS worktree_path,
        json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.lineage.rootThreadId') END = ${root.root_thread_id ?? id}
        AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        AND deleted_at IS NULL
      ORDER BY thread_id LIMIT ${MAX_THREADS + 1}`.pipe(Effect.mapError(unavailable));
    const children = new Map<string, (typeof family)[number][]>();
    for (const row of family.slice(0, MAX_THREADS)) {
      const siblings = children.get(row.parent_id) ?? [];
      siblings.push(row);
      children.set(row.parent_id, siblings);
    }
    const pending = [root];
    const visited = new Set<string>();
    const threads: ThreadCheckout[] = [];
    const excluded: ExcludedCheckout[] = [];
    for (const row of pending) {
      if (visited.has(row.thread_id) || row.thread_id.length > MAX_THREAD_TOOL_ID_LENGTH) continue;
      visited.add(row.thread_id);
      const threadId = ThreadId.make(row.thread_id);
      if (row.project_id !== root.project_id) {
        excluded.push({ threadId, reason: "cross_project" });
        continue;
      }
      if (row.worktree_path !== null && typeof row.worktree_path !== "string") {
        excluded.push({ threadId, reason: "missing_worktree" });
        continue;
      }
      threads.push({ id: threadId, worktreePath: row.worktree_path });
      pending.push(...(children.get(row.thread_id) ?? []));
    }
    return {
      projectId,
      projectRoot: project.workspace_root,
      threads,
      excluded,
      truncated: family.length > MAX_THREADS,
    };
  });

  const run = <A>(
    scope: McpInvocationScope,
    input: WorkStatusInput,
    action: (
      git: ReturnType<typeof makeBoundedGit>,
      resolved: Awaited<ReturnType<typeof resolveWorktrees>>,
      blocked: readonly string[],
      owner: Effect.Success<ReturnType<typeof ownership>>,
    ) => Promise<A>,
    budgetMs = REQUEST_MS,
  ) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        if (input.threadId.length > MAX_THREAD_TOOL_ID_LENGTH)
          return yield* invalid("The thread ID is too long.");
        const owner = yield* ownership(scope, input.threadId);
        const result = yield* Effect.tryPromise({
          try: async (signal) => {
            const deadline = performance.now() + budgetMs;
            const git = makeBoundedGit(deadline, signal, budgetMs === REQUEST_MS ? 2500 : 45_000);
            const blocked = await protectedRoots(protectedPaths);
            const resolved = await resolveWorktrees(
              git,
              owner.projectId,
              owner.projectRoot,
              owner.threads,
              blocked,
            );
            return await action(git, resolved, blocked, owner);
          },
          catch: (cause) =>
            cause instanceof InspectionInputError ? invalid(cause.message) : unavailable(),
        }).pipe(
          Effect.timeoutOrElse({
            duration: budgetMs,
            orElse: () => Effect.fail(unavailable()),
          }),
        );
        yield* authorize(scope, owner.projectId);
        return result;
      }),
    );

  const checkout = (resolved: Awaited<ReturnType<typeof resolveWorktrees>>, checkoutId: string) => {
    const result = resolved.checkouts.find((item) => item.checkoutId === checkoutId);
    if (result === undefined || result.detached)
      throw new InspectionInputError(
        "This checkout is unavailable for the requested thread. Refresh t3_work_status.",
      );
    return result;
  };

  return WorkspaceInspection.of({
    status: Effect.fn("WorkspaceInspection.status")((scope, input) =>
      run(scope, input, async (git, resolved, blocked, owner) => {
        const offset = input.offset ?? 0;
        const limit = Math.min(input.limit ?? 6, 8);
        const available = resolved.checkouts.slice(offset, offset + limit);
        let lineageTruncated = false;
        const checkouts = await Promise.all(
          available.map((item) => {
            let lineageBytes = 0;
            const threadIds = item.threadIds.filter((id) => {
              lineageBytes += Buffer.byteLength(JSON.stringify(id)) + 1;
              return lineageBytes <= 3072;
            });
            lineageTruncated ||= threadIds.length < item.threadIds.length;
            return status(git, { ...item, threadIds }, blocked);
          }),
        );
        const excluded = [...owner.excluded, ...resolved.excluded];
        // Combined lineage and reason metadata has a bound independent of Git output.
        let bytes = 0;
        const included = excluded.filter((issue) => {
          bytes += Buffer.byteLength(JSON.stringify(issue)) + 1;
          return bytes <= 4096;
        });
        return {
          threadId: input.threadId,
          state: resolved.checkouts.some(
            (item) => item.threadIds.includes(input.threadId) && !item.detached,
          )
            ? ("available" as const)
            : ("unavailable" as const),
          checkouts,
          excluded: included,
          unattributedWorktreeCount: resolved.unattributedWorktreeCount,
          nextOffset: offset + limit < resolved.checkouts.length ? offset + limit : null,
          truncated: owner.truncated || lineageTruncated || included.length < excluded.length,
        };
      }),
    ),
    diff: Effect.fn("WorkspaceInspection.diff")((scope, input) =>
      run(scope, input, (git, resolved, blocked) =>
        diff(git, checkout(resolved, input.checkoutId), input, blocked),
      ),
    ),
    read: Effect.fn("WorkspaceInspection.read")((scope, input) =>
      run(scope, input, (git, resolved, blocked) =>
        read(git, checkout(resolved, input.checkoutId), input, blocked),
      ),
    ),
    exportSnapshot: Effect.fn("WorkspaceInspection.exportSnapshot")(function* (scope, input) {
      if (scope.client?.linked !== true)
        return yield* denied("Snapshot export requires an opted-in inbound peer link.");
      return yield* run(
        scope,
        input,
        (git, resolved, blocked) => {
          const target = resolved.checkouts.find(
            (item) =>
              (input.checkoutId === undefined || item.checkoutId === input.checkoutId) &&
              (input.worktreePath === undefined || item.root === input.worktreePath) &&
              (input.checkoutId !== undefined ||
                input.worktreePath !== undefined ||
                item.threadIds.includes(input.threadId)),
          );
          if (target === undefined)
            throw new InspectionInputError(
              "This checkout is unavailable for the requested thread. Refresh t3_work_status.",
            );
          return exportSnapshot(git, target, blocked, input.includeWorkingTree ?? true);
        },
        90_000,
      );
    }),
  });
});

export const layer = Layer.effect(WorkspaceInspection, make);
