import * as ConversationPolicy from "../../../jones/conversationWorkspace/ConversationPolicy.ts";
import type { SourceRequest } from "../../../jones/conversationWorkspace/SourceBroker.ts";
import * as WorkspaceProvenance from "../../../jones/workspaceLifecycle/Provenance.ts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { WorktreeMcpFailure } from "@t3tools/contracts/worktreeMcp";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { type WorktreeListRef, WorktreeToolkit } from "./tools.ts";

const THREAD_DEFAULT_WORKTREE_LIST_LIMIT = 25;

const slimWorktreeRef = (ref: WorktreeListRef): WorktreeListRef => ({
  name: ref.name,
  ...(ref.isRemote === true ? { isRemote: true } : {}),
  ...(ref.remoteName !== undefined ? { remoteName: ref.remoteName } : {}),
  ...(ref.upstreamRef !== undefined ? { upstreamRef: ref.upstreamRef } : {}),
  ...(ref.current === true ? { current: true } : {}),
  ...(ref.isDefault === true ? { isDefault: true } : {}),
  ...(ref.worktreePath !== null && ref.worktreePath !== undefined
    ? { worktreePath: ref.worktreePath }
    : {}),
});

const source = Effect.fn("WorktreeHandlers.source")(function* (request: SourceRequest) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined || !scope.capabilities.has("worktree"))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Source tools require this conversation's worktree capability.",
    });
  const policy = yield* ConversationPolicy.ConversationPolicy;
  return yield* policy.source(scope.thread.threadId, request).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Source request failed or exceeded its bounds; use this turn's recorded commit and a smaller request.",
        }),
    ),
  );
});
const handlers = {
  t3_source_read: McpToolAccess.readsAsCaller((input) => source({ operation: "read", ...input })),
  t3_source_list: McpToolAccess.readsAsCaller((input) => source({ operation: "list", ...input })),
  t3_source_search: McpToolAccess.readsAsCaller((input) =>
    source({ operation: "search", ...input }),
  ),
  t3_source_history: McpToolAccess.readsAsCaller((input) =>
    input.operation === "diff"
      ? input.from === undefined
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Diff requires an exact from commit.",
            }),
          )
        : source({ operation: "diff", from: input.from })
      : source({ operation: input.operation }),
  ),
  t3_worktree_list: McpToolAccess.afterForwarding(
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const context = yield* McpInvocationContext.McpInvocationContext;
        if (!context.capabilities.has("worktree"))
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This credential cannot inspect worktrees.",
          });
        const { threadId, provenancePath, ...refs } = input;
        const isThreadCaller = context.thread !== undefined;
        const {
          projection: { thread },
        } = yield* readThread(threadId);
        const projects = yield* Project.ProjectService;
        const project = yield* projects
          .getById(thread.projectId)
          .pipe(Effect.mapError(unavailable));
        if (Option.isNone(project))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const result = yield* service
          .listRefs({
            ...refs,
            ...(isThreadCaller && refs.limit === undefined
              ? { limit: THREAD_DEFAULT_WORKTREE_LIST_LIMIT }
              : {}),
            worktreePath: thread.worktreePath,
            workspaceRoot: project.value.workspaceRoot,
          })
          .pipe(Effect.mapError(unavailable));
        const lookup = yield* WorkspaceProvenance.optionalLookup;
        const provenance = yield* lookup(
          provenancePath === undefined ? { threadId: thread.id } : { path: provenancePath },
        );
        return {
          ...result,
          refs: isThreadCaller ? result.refs.map(slimWorktreeRef) : result.refs,
          ...(provenance === undefined
            ? {}
            : { provenance: provenance.filter((p) => p.projectId === thread.projectId) }),
        };
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
        scope.thread === undefined ? listed : { ...listed, refs: listed.refs.map(slimWorktreeRef) },
      ),
  ),
  t3_worktree_handoff: McpToolAccess.actsAsCallerWithReceipt((input, beforeWrite, activeRunId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(
        scope,
        input,
        activeRunId,
        beforeWrite.pipe(
          Effect.mapError(
            (cause) =>
              new WorktreeMcpFailure({ code: "capability_denied", message: cause.message }),
          ),
        ),
      );
    }),
  ),
  t3_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
