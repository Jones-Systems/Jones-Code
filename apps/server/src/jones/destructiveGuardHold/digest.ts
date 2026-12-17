// oxlint-disable-next-line effecttsgo/node-builtin-import -- a deterministic digest also serves synchronous comparison.
import * as NodeCrypto from "node:crypto";

import { stableStringify } from "@t3tools/shared/relaySigning";

/**
 * The digest an approval names. It binds the thread, the slot (item or member) and the exact effect
 * the agent described, so an approval for one slot cannot be replayed for another and an agent that
 * later changes its mind about the effect holds a different digest than the one M Jones saw.
 */
export const guardEffectDigest = (input: {
  readonly threadId: string;
  readonly itemId: string;
  readonly memberId?: string;
  readonly effect: unknown;
}): string =>
  NodeCrypto.createHash("sha256")
    .update(
      stableStringify({
        v: 1,
        kind: "jones.destructive-guard-effect",
        threadId: input.threadId,
        itemId: input.itemId,
        memberId: input.memberId ?? null,
        effect: input.effect,
      }),
    )
    .digest("hex");

/** Identifies a proposal so a retry with the same request ID is told apart from a different one. */
export const guardProposalDigest = (threadId: string, proposal: unknown): string =>
  NodeCrypto.createHash("sha256")
    .update(stableStringify({ v: 1, kind: "jones.destructive-guard-proposal", threadId, proposal }))
    .digest("hex");
