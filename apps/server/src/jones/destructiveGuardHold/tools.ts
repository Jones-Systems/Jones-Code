import {
  GuardApprovalListInput,
  GuardApprovalListResult,
  GuardApprovalCancelInput,
  GuardApprovalCancelResult,
  DestructiveGuardProposal,
  DestructiveGuardProposalReceipt,
  type DestructiveGuardHoldError,
  type DestructiveGuardHoldOrigin,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import { isVoiceIngressChannel } from "@t3tools/contracts/jones/ingressProvenance";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import {
  McpInvocationContext,
  hiddenFromOutsideClients,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  IngressProvenanceService,
  type ResolvedRunLineage,
} from "../ingressProvenance/IngressProvenanceService.ts";
import { GuardHoldService } from "./GuardHoldService.ts";

export const REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL = "t3_request_destructive_batch_approval";

/** Where a hold says it came from. A run with no recorded lineage was typed by the owner. */
export const holdOriginFor = (
  lineage: ResolvedRunLineage | undefined,
): { origin: DestructiveGuardHoldOrigin; transcriptExcerpt: string | undefined } => {
  if (lineage === undefined)
    return {
      origin: { channel: "interactive_ui", originLabel: "Manual", isVoice: false },
      transcriptExcerpt: undefined,
    };
  const isVoice = isVoiceIngressChannel(lineage.channel);
  return {
    origin: { channel: lineage.channel, originLabel: lineage.originLabel, isVoice },
    transcriptExcerpt: isVoice ? lineage.provenance?.transcriptExcerpt : undefined,
  };
};

const RequestDestructiveBatchApprovalTool = Tool.make(REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL, {
  description: [
    "Ask M Jones to approve a batch of destructive actions in one place before you take them. Needs an agent running inside a T3 thread. This only asks: it removes nothing, and it returns right away with a holdId and the digest of each item.",
    'Group naturally. Put homogeneous items of the same risk in ONE item with `members` (for example every merged-and-pushed worktree as members of one item, each with its own memberId, label and measured `expectedRemovedBytes`). Make a separate item only for something with a distinct risk, such as work that is unpushed or irreversible, and give it a `riskLabel` like "Unpushed". Do not make one item per file or per worktree when they share a risk.',
    'Per item: `title`, a one-sentence `shortExplanation` a person can decide on without opening anything, optional `expandedExplanation` and `bullets` for detail, `reversibility` (`recoverable` or `irreversible`), and `expectedRemovedBytes` or `expectedRemovedSummary` (such as "12 files") when you have measured it. `effect` is the exact structured description of what you will do; the server hashes it, and you must act only on an approved digest that matches it.',
    "M Jones may approve some items or members and skip the rest, and may add a note. The result arrives in this thread as a message holding the approved and skipped digests and his note. Act only on what was approved, and read the note. If the hold expires, nothing was approved. Use a stable `clientRequestId` so a retry reads the same hold back instead of making a second.",
    "Check status with t3_list_destructive_batch_approvals. Cancel superseded pending holds with t3_cancel_destructive_batch_approval.",
    "Agents, scheduled tasks and voice cannot answer a hold; only M Jones can, in the app.",
  ].join(" "),
  parameters: DestructiveGuardProposal,
  success: DestructiveGuardProposalReceipt,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [GuardHoldService, ThreadManagementService, McpInvocationContext],
})
  .annotate(Tool.Title, "Request destructive batch approval")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients);

const listApprovals = Tool.make("t3_list_destructive_batch_approvals", {
  description:
    "List destructive batch approvals in this thread. Defaults to pending. Include resolved, expired or cancelled in statuses to check earlier requests. Only the owner's recorded decision approves work.",
  parameters: GuardApprovalListInput,
  success: GuardApprovalListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [GuardHoldService, McpInvocationContext],
})
  .annotate(Tool.Title, "List destructive batch approvals")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients);

const cancelApproval = Tool.make("t3_cancel_destructive_batch_approval", {
  description:
    "Withdraw a superseded pending destructive batch approval in this thread by holdId. This approves nothing and cannot change a completed decision.",
  parameters: GuardApprovalCancelInput,
  success: GuardApprovalCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [GuardHoldService, ThreadManagementService, McpInvocationContext],
})
  .annotate(Tool.Title, "Cancel destructive batch approval")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients);

const callingThread = McpInvocationContext.pipe(
  Effect.flatMap((scope) => requireThreadScope(scope, "Destructive batch approvals")),
  Effect.map((scope) => scope.thread.threadId),
);

const mapFailure = (error: DestructiveGuardHoldError) =>
  new OrchestratorMcpFailure({
    code: error.code === "storage_unavailable" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const requestDestructiveBatchApprovalHandler = McpToolAccess.actsAsCaller(
  (proposal: DestructiveGuardProposal) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const holds = yield* GuardHoldService;
      const provenance = yield* Effect.serviceOption(IngressProvenanceService);
      const current = Option.isNone(provenance)
        ? undefined
        : yield* provenance.value.currentRun(threadId).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Where this run came from could not be read, so no request was made.",
                }),
            ),
          );
      const { origin, transcriptExcerpt } = holdOriginFor(current?.lineage);
      const created = yield* holds
        .create({ threadId, proposal, origin, transcriptExcerpt })
        .pipe(Effect.mapError(mapFailure));
      return created.receipt;
    }),
);

export const toolkit = Toolkit.make(
  RequestDestructiveBatchApprovalTool,
  listApprovals,
  cancelApproval,
);
export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_list_destructive_batch_approvals: McpToolAccess.readsAsCaller(
    (input: typeof GuardApprovalListInput.Type) =>
      Effect.gen(function* () {
        const holds = yield* GuardHoldService;
        return yield* holds
          .listApprovals(yield* callingThread, input.statuses)
          .pipe(Effect.mapError(mapFailure));
      }),
  ),
  t3_cancel_destructive_batch_approval: McpToolAccess.actsAsCaller(
    ({ holdId }: typeof GuardApprovalCancelInput.Type) =>
      Effect.gen(function* () {
        const holds = yield* GuardHoldService;
        const hold = yield* holds
          .cancel(yield* callingThread, holdId)
          .pipe(Effect.mapError(mapFailure));
        return { holdId, revision: hold.revision, status: "cancelled" as const };
      }),
  ),
  [REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL]: requestDestructiveBatchApprovalHandler,
});
