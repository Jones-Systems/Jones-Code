import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";

export type ClaudeResetChoice =
  | { readonly creditId: string }
  | { readonly refused: string }
  | undefined;

/**
 * Which reset to claim, given the one whose claim Claude never answered. That one may have gone
 * through, so it is claimed again before a different one: the same request cannot spend it twice.
 * Another may be picked once Claude stops offering it. Undefined means there is nothing to claim.
 */
export function chooseClaudeReset(
  credits: ServerProviderResetCredits | undefined,
  requested: string | undefined,
  unanswered: string | undefined,
): ClaudeResetChoice {
  if (unanswered !== undefined) {
    // A retry that names no reset means the unanswered one, never the next in line.
    if (requested === undefined || requested === unanswered) return { creditId: unanswered };
    const offered = credits?.options?.find((option) => option.creditId === unanswered);
    if (offered !== undefined)
      return {
        refused: `Claude has not confirmed the ${offered.label} you used first. Try that one again before using another.`,
      };
  }
  const creditId =
    requested === undefined
      ? credits?.nextCreditId
      : credits?.options?.find((option) => option.creditId === requested)?.creditId;
  return creditId ? { creditId } : undefined;
}
