import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  WorkDiffInput,
  WorkDiffResult,
  WorkReadInput,
  WorkReadResult,
  WorkStatusInput,
  WorkStatusResult,
} from "@t3tools/contracts/jones/workspaceInspection";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { WorkspaceInspection } from "./WorkspaceInspection.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, WorkspaceInspection];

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
);

const handlers = {
  t3_work_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const inspection = yield* WorkspaceInspection;
      return yield* inspection.status(scope, input);
    }),
  ),
  t3_work_diff: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const inspection = yield* WorkspaceInspection;
      return yield* inspection.diff(scope, input);
    }),
  ),
  t3_work_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const inspection = yield* WorkspaceInspection;
      return yield* inspection.read(scope, input);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof toolkit.tools>;

export const handlersLayer = McpToolAccess.toLayer(toolkit, handlers);
