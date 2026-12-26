import {
  WorkDiffInput,
  WorkDiffResult,
  WorkFetchInput,
  WorkFetchResult,
  WorkReadInput,
  WorkReadResult,
  WorkStatusInput,
  WorkStatusResult,
} from "@t3tools/contracts/jones/workspaceInspection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Fetch from "./WorkspaceFetch.ts";
import * as Inspection from "./WorkspaceInspection.ts";

const WorkspaceInspection = Inspection.WorkspaceInspection;
const dependencies = [McpInvocationContext.McpInvocationContext, WorkspaceInspection];
export const servicesLayer = Layer.merge(Inspection.layer, Fetch.layer);

export const toolkit = Toolkit.make(
  Tool.make("t3_work_status", {
    description:
      "List Git checkouts owned by a thread and its descendant subagents. Pass environmentId to read on a linked environment whose owner has enabled worktree reading for this link. Use the returned checkoutId for diff and file reads.",
    parameters: WorkStatusInput,
    success: WorkStatusResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true),
  Tool.make("t3_work_diff", {
    description:
      "Read a bounded page of tracked changes and eligible untracked files. Committed changes use base or the branch upstream. Set log to include unpushed commit IDs and permitted paths. Advance nextOffset and nextLogOffset separately.",
    parameters: WorkDiffInput,
    success: WorkDiffResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true),
  Tool.make("t3_work_read", {
    description:
      "Read lines of one file or list a directory within a thread-owned checkout. Use a Git-relative path, or an empty path for the root. Pass nextOffset as offset for the next page. Symlinks return their type only.",
    parameters: WorkReadInput,
    success: WorkReadResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true),
  Tool.make("t3_work_fetch", {
    description:
      "Copy a linked thread's Git snapshot into a new local worktree. Requires local full-access/default and an enabled inbound worktree reading grant on the source. Pass sourceEnvironmentId and threadId, optionally a checkoutId from t3_work_status or its worktreePath. includeWorkingTree defaults to true and restores staged and unstaged state separately. The source checkout stays live.",
    parameters: WorkFetchInput,
    success: WorkFetchResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      Fetch.WorkspaceFetch,
      Threads.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
);

/**
 * The peer sees only this environment's link and its grant, so a client that may not inspect
 * worktrees here is refused before the call leaves. Another link's grant stops at this environment.
 */
const forwardsForThreads = () =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) =>
      scope.thread === undefined
        ? new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Workspace inspection in a linked environment requires a local thread.",
          })
        : Effect.void,
    ),
  );

const handlers = {
  t3_work_status: McpToolAccess.reads(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const inspection = yield* WorkspaceInspection;
        return yield* inspection.status(scope, input);
      }),
    forwardsForThreads,
  ),
  t3_work_diff: McpToolAccess.reads(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const inspection = yield* WorkspaceInspection;
        return yield* inspection.diff(scope, input);
      }),
    forwardsForThreads,
  ),
  t3_work_read: McpToolAccess.reads(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const inspection = yield* WorkspaceInspection;
        return yield* inspection.read(scope, input);
      }),
    forwardsForThreads,
  ),
  t3_work_fetch: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const fetcher = yield* Fetch.WorkspaceFetch;
      return yield* fetcher.fetch(scope, input, check);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof toolkit.tools>;

export const handlersLayer = McpToolAccess.toLayer(toolkit, handlers);
