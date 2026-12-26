import {
  WorktreePublishCancelMcpInput,
  WorktreePublishPeerReleaseResult,
  WorktreePublishPeerStatus,
  WorktreePublishRequestMcpInput,
  WorktreePublishStatusMcpInput,
  WorktreeTakeoverReleaseMcpInput,
} from "@t3tools/contracts/jones/worktreePublish";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Client from "./WorktreePublishClient.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  Threads.ThreadManagementService,
  Client.WorktreePublishClient,
];

export const toolkit = Toolkit.make(
  Tool.make("t3_worktree_publish_request", {
    description:
      "Request that a linked owning environment publish a thread's Git worktree/branch to its remote so this environment can fetch and check it out cleanly. Deterministic on the owner (no LLM wake). Protected hosts (such as the owner's laptop) hold the request for one-click owner approval showing unpushed commits, dirty tracked files, and untracked/secret manifests; trusted lower-tier peers with auto-publish enabled may fulfill clean snapshots automatically. Use intent='snapshot' (default) to keep branch ownership on the origin, or intent='takeover' to request exclusive branch handover. Pass a stable clientRequestId for idempotency.",
    parameters: WorktreePublishRequestMcpInput,
    success: WorktreePublishPeerStatus,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
  Tool.make("t3_worktree_publish_status", {
    description:
      "Check the status of a cross-environment worktree publish request. Supports bounded long-polling with waitMs (up to 25000 ms). Once status is 'published', returns the verified remote ref, branch, commit SHA, ownership state, and omission counts.",
    parameters: WorktreePublishStatusMcpInput,
    success: WorktreePublishPeerStatus,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
  Tool.make("t3_worktree_publish_cancel", {
    description:
      "Withdraw a pending cross-environment worktree publish request on the owning environment. Returns the current status if the request was already approved or published.",
    parameters: WorktreePublishCancelMcpInput,
    success: WorktreePublishPeerStatus,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
  Tool.make("t3_worktree_takeover_release", {
    description:
      "Signal handback of a previously taken-over branch to the owning environment after pushing your final commits. Pass the verified releaseSha; the owner can then reclaim (and optionally fast-forward) their local branch.",
    parameters: WorktreeTakeoverReleaseMcpInput,
    success: WorktreePublishPeerReleaseResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
);

const writeOptions = { linkedCallers: { refused: "use this environment's links" } };

const handlers = {
  t3_worktree_publish_request: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* Client.WorktreePublishClient;
        return yield* client.requestPublish(scope, input);
      }),
    writeOptions,
  ),
  t3_worktree_publish_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const client = yield* Client.WorktreePublishClient;
      return yield* client.getStatus(scope, input);
    }),
  ),
  t3_worktree_publish_cancel: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* Client.WorktreePublishClient;
        return yield* client.cancel(scope, input);
      }),
    writeOptions,
  ),
  t3_worktree_takeover_release: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = yield* Client.WorktreePublishClient;
        return yield* client.releaseTakeover(scope, input);
      }),
    writeOptions,
  ),
} satisfies McpToolAccess.Handlers<typeof toolkit.tools>;

export const handlersLayer = McpToolAccess.toLayer(toolkit, handlers);
export const servicesLayer = Client.layer;
