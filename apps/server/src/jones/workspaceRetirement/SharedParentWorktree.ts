import type { WorkspaceRetirementOutcome } from "@t3tools/contracts/jones/workspaceRetirement";

/**
 * The settle script of a child that works in its parent's checkout never runs: cleanup there
 * belongs to the parent. A deleted or missing parent owns nothing, so its child stays undecided.
 */
export const parentOwnsWorktree = (
  parent: { readonly worktreePath: string | null; readonly deletedAt: unknown } | null,
  worktree: string,
) => parent !== null && parent.deletedAt === null && parent.worktreePath === worktree;

/**
 * Closes only the child's never-issued script. The recorded state is "held" and the intent is
 * cancelled, never completed, so it is no evidence that the shared checkout may be removed.
 */
export const settleScriptNotApplicable = (input: {
  readonly eventId: string;
  readonly threadId: string;
  readonly parentThreadId: string;
  readonly worktree: string;
}): WorkspaceRetirementOutcome => ({
  state: "held",
  reasonCodes: ["settle_script_not_applicable"],
  receiptId: null,
  fingerprint: null,
  paths: [],
  details: [
    {
      reason: "settle_script_not_applicable",
      target: input.worktree,
      root: input.worktree,
      fact: "This thread shares its parent's checkout, so it has no settle script of its own. Nothing is claimed about the checkout's content.",
      missingFact: null,
      lineage: [
        {
          threadId: input.threadId,
          settlementEventId: input.eventId,
          parentThreadId: input.parentThreadId,
        },
      ],
      nextAction: "None for this thread. The parent thread owns cleanup of this checkout.",
    },
  ],
  outputObligations: [],
});
