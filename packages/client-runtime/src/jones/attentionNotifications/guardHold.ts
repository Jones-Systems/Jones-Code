/**
 * Turns a server's destructive guard hold into the card's view, and the card's answer back into
 * the `guardHold.resolve` payload for that exact hold and revision.
 */
import type {
  DestructiveGuardHold,
  DestructiveGuardHoldItem,
  DestructiveGuardHoldResolution,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import { mSource, msg, type M } from "gt-i18n";

import type {
  DestructiveBatchItem,
  DestructiveBatchView,
  DestructiveDecision,
  DestructiveOriginKind,
} from "./destructiveBatch.ts";

/** Only a typed request is `manual`; a queue, agent, scheduled or unattested one is `other`. */
function originKind(hold: DestructiveGuardHold): DestructiveOriginKind {
  if (hold.origin.isVoice) return "voice";
  switch (hold.origin.channel) {
    case "interactive_ui":
      return "manual";
    case "mobile_ui":
      return "mobile";
    default:
      return "other";
  }
}

/** The item's own size, or the sum of its members when every one of them has a known size. */
function itemSizeBytes(item: DestructiveGuardHoldItem): number | null {
  if (item.expectedRemovedBytes !== undefined) return item.expectedRemovedBytes;
  const members = item.members ?? [];
  if (members.length === 0) return null;
  let total = 0;
  for (const member of members) {
    if (member.expectedRemovedBytes === undefined) return null;
    total += member.expectedRemovedBytes;
  }
  return total;
}

function batchItem(item: DestructiveGuardHoldItem, resolve: M): DestructiveBatchItem {
  const riskLabel =
    item.riskLabel ??
    (item.reversibility === "irreversible" ? resolve(msg("Irreversible")) : undefined);
  return {
    id: item.itemId,
    label: item.title,
    sizeBytes: itemSizeBytes(item),
    sizeSummary: item.expectedRemovedSummary,
    description: item.shortExplanation,
    riskLabel,
    expandedExplanation: item.expandedExplanation,
    bullets: item.bullets,
    members: item.members?.map((member) => ({
      id: member.memberId,
      label: member.label,
      sizeBytes: member.expectedRemovedBytes ?? null,
      meta: member.meta,
      defaultSelected: member.defaultSelected,
    })),
  };
}

/**
 * The card's view of a hold. The origin says only where the request came from, as the server
 * describes it; its label can already name the kind, which `originPillLabel` does not repeat. A
 * transcript excerpt is offered only for a voice request.
 */
export function guardHoldBatchView(
  hold: DestructiveGuardHold,
  resolve: M = mSource,
): DestructiveBatchView {
  const isVoice = hold.origin.isVoice;
  return {
    id: hold.holdId,
    shortTitle: hold.items[0]?.title ?? hold.holdId,
    origin: {
      kind: originKind(hold),
      device: hold.origin.originLabel,
      ...(isVoice && hold.transcriptExcerpt !== undefined
        ? { transcriptExcerpt: hold.transcriptExcerpt }
        : {}),
    },
    items: hold.items.map((item) => batchItem(item, resolve)),
  };
}

/**
 * Approves what was ticked and skips the rest, at the revision the card showed. An approved item
 * with members names exactly the members ticked; a skipped item names none.
 */
export function guardHoldApproveResolution(
  hold: Pick<DestructiveGuardHold, "holdId" | "revision" | "items">,
  decision: DestructiveDecision,
): DestructiveGuardHoldResolution {
  const approved = new Set(decision.approvedItemIds);
  const approvedMemberIdsByItem: Record<string, ReadonlyArray<string>> = {};
  for (const item of hold.items) {
    if (!approved.has(item.itemId) || item.members === undefined) continue;
    approvedMemberIdsByItem[item.itemId] = decision.approvedMemberIds[item.itemId] ?? [];
  }
  return {
    holdId: hold.holdId,
    revision: hold.revision,
    approvedItemIds: hold.items.map((item) => item.itemId).filter((id) => approved.has(id)),
    ...(Object.keys(approvedMemberIdsByItem).length === 0 ? {} : { approvedMemberIdsByItem }),
    skippedItemIds: hold.items.map((item) => item.itemId).filter((id) => !approved.has(id)),
    ...(decision.note === null ? {} : { note: decision.note }),
  };
}

/** Skips every item, with the note if there is one. */
export function guardHoldDenyAllResolution(
  hold: Pick<DestructiveGuardHold, "holdId" | "revision" | "items">,
  note: string | null,
): DestructiveGuardHoldResolution {
  const trimmed = note?.trim() ?? "";
  return {
    holdId: hold.holdId,
    revision: hold.revision,
    approvedItemIds: [],
    skippedItemIds: hold.items.map((item) => item.itemId),
    ...(trimmed.length === 0 ? {} : { note: trimmed }),
  };
}

/**
 * What a failed answer means for the card. `ended`: the hold was answered, expired or removed
 * elsewhere, so the card goes. `changed`: the hold moved on since it was shown, so the card reloads
 * it. `failed`: nothing changed on the server, so the card stays for another try.
 */
export type GuardHoldFailureOutcome = "ended" | "changed" | "failed";

export function classifyGuardHoldFailure(error: unknown): GuardHoldFailureOutcome {
  if (typeof error !== "object" || error === null) return "failed";
  const tagged = error as { readonly _tag?: unknown; readonly code?: unknown };
  if (tagged._tag !== "DestructiveGuardHoldError") return "failed";
  switch (tagged.code) {
    case "hold_not_found":
    case "hold_not_pending":
      return "ended";
    case "stale_revision":
      return "changed";
    default:
      return "failed";
  }
}
