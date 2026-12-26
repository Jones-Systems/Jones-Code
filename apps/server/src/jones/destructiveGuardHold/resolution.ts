import type {
  DestructiveGuardHold,
  DestructiveGuardHoldDecision,
  DestructiveGuardHoldResolution,
} from "@t3tools/contracts/jones/destructiveGuardHold";

export type ResolutionPlan =
  | { readonly ok: true; readonly decision: DestructiveGuardHoldDecision }
  | {
      readonly ok: false;
      readonly code: "stale_revision" | "invalid_resolution";
      readonly detail?: string;
    };

const invalid = (detail: string): ResolutionPlan => ({
  ok: false,
  code: "invalid_resolution",
  detail,
});

const duplicates = (ids: ReadonlyArray<string>) => new Set(ids).size !== ids.length;

/**
 * Checks an answer against the exact hold it names, and builds the decision to record. Every item
 * is approved or skipped; an approved item with members names a non-empty subset of them; nothing
 * unknown is accepted. The revision must be the hold's current one.
 */
export const planResolution = (
  hold: DestructiveGuardHold,
  input: DestructiveGuardHoldResolution,
  resolvedAt: string,
): ResolutionPlan => {
  if (input.holdId !== hold.holdId)
    return invalid("The answer names a different approval request.");
  if (input.revision !== hold.revision) return { ok: false, code: "stale_revision" };

  const known = new Map(hold.items.map((item) => [item.itemId, item] as const));
  const { approvedItemIds, skippedItemIds } = input;
  if (
    duplicates(approvedItemIds) ||
    duplicates(skippedItemIds) ||
    duplicates([...approvedItemIds, ...skippedItemIds])
  )
    return invalid("An item can be approved or skipped once, not both.");
  for (const itemId of [...approvedItemIds, ...skippedItemIds])
    if (!known.has(itemId)) return invalid(`Unknown item: ${itemId}.`);
  if (approvedItemIds.length + skippedItemIds.length !== known.size)
    return invalid("Every item must be approved or skipped.");

  const approved = new Set(approvedItemIds);
  const memberSelections = input.approvedMemberIdsByItem ?? {};
  for (const itemId of Object.keys(memberSelections)) {
    const item = known.get(itemId);
    if (item === undefined) return invalid(`Unknown item: ${itemId}.`);
    if (!approved.has(itemId)) return invalid(`Members were chosen for a skipped item: ${itemId}.`);
    if (item.members === undefined) return invalid(`${itemId} has no members to choose.`);
  }

  const approvedMemberIdsByItem: Record<string, ReadonlyArray<string>> = {};
  for (const itemId of approvedItemIds) {
    const members = known.get(itemId)?.members;
    if (members === undefined) continue;
    const chosen = memberSelections[itemId];
    if (chosen === undefined || chosen.length === 0)
      return invalid(`Choose at least one member of ${itemId}, or skip it.`);
    if (duplicates(chosen)) return invalid(`A member of ${itemId} was chosen twice.`);
    const memberIds = new Set(members.map((member) => member.memberId));
    for (const memberId of chosen)
      if (!memberIds.has(memberId)) return invalid(`Unknown member of ${itemId}: ${memberId}.`);
    approvedMemberIdsByItem[itemId] = chosen;
  }

  const note = input.note?.trim();
  return {
    ok: true,
    decision: {
      approvedItemIds,
      ...(Object.keys(approvedMemberIdsByItem).length === 0 ? {} : { approvedMemberIdsByItem }),
      skippedItemIds,
      ...(note === undefined || note.length === 0 ? {} : { note }),
      resolvedAt,
    },
  };
};
