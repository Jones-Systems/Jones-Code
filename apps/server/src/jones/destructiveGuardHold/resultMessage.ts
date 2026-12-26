import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";

const GUARD_RESULT_KIND = "jones.destructive-guard-result/v1";

/** The stable ID of the one message that tells a thread how its hold ended. */
export const guardResultCommandId = (holdId: string) => `jones:guard-hold:${holdId}:result`;
export const guardResultMessageId = (holdId: string) => `jones:guard-hold:${holdId}:result:message`;

/**
 * What the thread's agent reads when a hold ends. The JSON is exact; the sentence says what to do
 * with it. M Jones's note follows, quoted as his words, so it reads as an instruction from him and
 * not as part of the machine-readable result.
 */
export const guardResultMessageText = (hold: DestructiveGuardHold): string => {
  const decision = hold.decision;
  const approvedIds = new Set(decision?.approvedItemIds ?? []);
  const result = {
    kind: GUARD_RESULT_KIND,
    holdId: hold.holdId,
    revision: hold.revision,
    status: hold.status,
    approved: hold.items
      .filter((item) => approvedIds.has(item.itemId))
      .map((item) => {
        const memberIds = decision?.approvedMemberIdsByItem?.[item.itemId];
        const members =
          memberIds === undefined
            ? undefined
            : (item.members ?? [])
                .filter((member) => memberIds.includes(member.memberId))
                .map((member) => ({
                  memberId: member.memberId,
                  effectDigest: member.effectDigest,
                }));
        return {
          itemId: item.itemId,
          effectDigest: item.effectDigest,
          ...(members === undefined ? {} : { members }),
        };
      }),
    skipped: hold.items
      .filter((item) => !approvedIds.has(item.itemId))
      .map((item) => ({ itemId: item.itemId, effectDigest: item.effectDigest })),
  };
  const headline =
    hold.status === "resolved"
      ? `Destructive batch approval ${hold.holdId}: M Jones answered. Act only on the approved items and members whose digests match what you proposed. Do not act on skipped items.`
      : `Destructive batch approval ${hold.holdId} ${hold.status}: nothing was approved. Do not act on any of its items. Propose again if the work is still needed.`;
  const note = decision?.note;
  return [
    headline,
    "",
    "```json",
    JSON.stringify(result, null, 2),
    "```",
    ...(note === undefined || note.length === 0 ? [] : ["", `Note from M Jones: ${note}`]),
  ].join("\n");
};
