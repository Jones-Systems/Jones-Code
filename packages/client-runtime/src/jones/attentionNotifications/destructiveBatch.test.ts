import { describe, expect, it } from "@effect/vitest";
import { mFallback, type M } from "gt-i18n";

import {
  approveButtonLabel,
  buildDestructiveDecision,
  formatDestructiveBytes,
  hasTranscriptExcerpt,
  initialDestructiveSelection,
  itemCheckState,
  itemHasDetails,
  originPillLabel,
  summarizeDestructiveSelection,
  toggleDestructiveItem,
  toggleDestructiveMember,
  type DestructiveBatchItem,
} from "./destructiveBatch.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const items: ReadonlyArray<DestructiveBatchItem> = [
  { id: "cache", label: "Delete build caches", sizeBytes: 1.2 * GB },
  {
    id: "worktrees",
    label: "Remove stale worktrees",
    sizeBytes: 600 * MB,
    members: [
      { id: "w1", label: "feat-a", sizeBytes: 400 * MB },
      { id: "w2", label: "feat-b", sizeBytes: 200 * MB },
      { id: "w3", label: "feat-c", sizeBytes: null },
    ],
  },
  { id: "logs", label: "Truncate logs", sizeBytes: null, bullets: ["Keeps the last 7 days"] },
  { id: "tmp", label: "Clear temp files", sizeBytes: 20 * MB },
];

describe("destructive batch selection", () => {
  it("starts with everything approved, members included", () => {
    const selection = initialDestructiveSelection(items);
    expect(items.map((item) => itemCheckState(item, selection))).toEqual([
      "checked",
      "checked",
      "checked",
      "checked",
    ]);
    const summary = summarizeDestructiveSelection(items, selection);
    expect(summary).toMatchObject({ selectedCount: 4, skippedCount: 0, totalCount: 4 });
  });

  it("recalculates the selected count and size as items are skipped", () => {
    let selection = initialDestructiveSelection(items);
    selection = toggleDestructiveItem(items, selection, "cache");
    selection = toggleDestructiveItem(items, selection, "logs");
    const summary = summarizeDestructiveSelection(items, selection);
    expect(summary.selectedCount).toBe(2);
    expect(summary.skippedCount).toBe(2);
    // Worktrees: 400 + 200 MB known, one member of unknown size; plus 20 MB of temp files.
    expect(summary.selectedBytes).toBe(620 * MB);
    expect(summary.sizeIsPartial).toBe(true);
  });

  it("shows an indeterminate group when only some members are approved", () => {
    let selection = initialDestructiveSelection(items);
    selection = toggleDestructiveMember(items, selection, "worktrees", "w2");
    const group = items[1]!;
    expect(itemCheckState(group, selection)).toBe("indeterminate");
    // A partly approved group still counts as selected, with only its approved members' size.
    const summary = summarizeDestructiveSelection(items, selection);
    expect(summary.selectedCount).toBe(4);
    expect(summary.selectedBytes).toBe(1.2 * GB + 400 * MB + 20 * MB);
  });

  it("clears an indeterminate group first, and approves all again from fully cleared", () => {
    let selection = initialDestructiveSelection(items);
    selection = toggleDestructiveMember(items, selection, "worktrees", "w1");
    const group = items[1]!;
    expect(itemCheckState(group, selection)).toBe("indeterminate");
    // Not fully checked, so the group checkbox approves everything...
    selection = toggleDestructiveItem(items, selection, "worktrees");
    expect(itemCheckState(group, selection)).toBe("checked");
    // ...and a fully checked one clears it.
    selection = toggleDestructiveItem(items, selection, "worktrees");
    expect(itemCheckState(group, selection)).toBe("unchecked");
    expect(summarizeDestructiveSelection(items, selection).selectedCount).toBe(3);
  });

  it("reports no total when nothing approved has a known size", () => {
    let selection = initialDestructiveSelection(items);
    for (const id of ["cache", "worktrees", "tmp"]) {
      selection = toggleDestructiveItem(items, selection, id);
    }
    const summary = summarizeDestructiveSelection(items, selection);
    expect(summary.selectedCount).toBe(1);
    expect(summary.selectedBytes).toBeNull();
    expect(summary.sizeIsPartial).toBe(true);
  });

  it("ignores unknown ids", () => {
    const selection = initialDestructiveSelection(items);
    expect(toggleDestructiveItem(items, selection, "nope")).toBe(selection);
    expect(toggleDestructiveMember(items, selection, "worktrees", "nope")).toBe(selection);
    expect(toggleDestructiveMember(items, selection, "cache", "w1")).toBe(selection);
  });
});

describe("destructive batch presentation", () => {
  it("offers details only when there is an explanation, bullets or members", () => {
    expect(items.map(itemHasDetails)).toEqual([false, true, true, false]);
    expect(itemHasDetails({ id: "x", label: "x", sizeBytes: 1, expandedExplanation: "  " })).toBe(
      false,
    );
    expect(itemHasDetails({ id: "x", label: "x", sizeBytes: 1, expandedExplanation: "Why" })).toBe(
      true,
    );
  });

  it("formats sizes with at most three significant figures", () => {
    expect(formatDestructiveBytes(1.78 * GB)).toBe("1.78 GB");
    expect(formatDestructiveBytes(412 * MB)).toBe("412 MB");
    expect(formatDestructiveBytes(12.34 * MB)).toBe("12.3 MB");
    expect(formatDestructiveBytes(0)).toBe("0 B");
    expect(formatDestructiveBytes(900)).toBe("900 B");
  });

  it("labels the origin without any speaker-verification wording", () => {
    expect(originPillLabel({ kind: "voice", device: "MacBook" })).toBe("Voice · MacBook");
    expect(originPillLabel({ kind: "manual", device: "MacBook" })).toBe("Manual · MacBook");
    expect(originPillLabel({ kind: "mobile", device: "iPhone" })).toBe("Mobile · iPhone");
    expect(originPillLabel({ kind: "manual", device: " " })).toBe("Manual");
  });

  it("does not repeat a kind the server's label already names", () => {
    // A typed request with no lineage is labelled just "Manual" by the server.
    expect(originPillLabel({ kind: "manual", device: "Manual" })).toBe("Manual");
    expect(originPillLabel({ kind: "manual", device: " manual " })).toBe("Manual");
    expect(originPillLabel({ kind: "mobile", device: "Mobile" })).toBe("Mobile");
    expect(originPillLabel({ kind: "voice", device: "Voice" })).toBe("Voice");
    // Labels that start with the kind keep their device, with the separator normalized.
    expect(originPillLabel({ kind: "manual", device: "Manual · MacBook" })).toBe(
      "Manual · MacBook",
    );
    expect(originPillLabel({ kind: "voice", device: "Voice · MacBook" })).toBe("Voice · MacBook");
    expect(originPillLabel({ kind: "mobile", device: "mobile·iPhone" })).toBe("Mobile · iPhone");
    // A label that names the kind as a word of its own stays as written.
    expect(originPillLabel({ kind: "mobile", device: "Mobile Dispatcher" })).toBe(
      "Mobile Dispatcher",
    );
    expect(originPillLabel({ kind: "voice", device: "MacBook · Voice" })).toBe("MacBook · Voice");
    // A word that only begins like the kind is still a device.
    expect(originPillLabel({ kind: "manual", device: "Manually run" })).toBe(
      "Manual · Manually run",
    );
  });

  it("localizes the kind word and still recognizes the server's English one", () => {
    const words: Record<string, string> = { Manual: "Manuell", Voice: "Sprache", Mobile: "Mobil" };
    const german: M = (encodedMsg, options) => {
      const english = mFallback(encodedMsg, options);
      return (
        typeof english === "string" ? (words[english] ?? english) : english
      ) as typeof english;
    };
    expect(originPillLabel({ kind: "manual", device: "Manual" }, german)).toBe("Manuell");
    expect(originPillLabel({ kind: "manual", device: "Manual · MacBook" }, german)).toBe(
      "Manuell · MacBook",
    );
    expect(originPillLabel({ kind: "manual", device: "MacBook" }, german)).toBe(
      "Manuell · MacBook",
    );
  });

  it("names an origin the card has no word for only by the server's label", () => {
    expect(originPillLabel({ kind: "other", device: "Scheduled" })).toBe("Scheduled");
    expect(originPillLabel({ kind: "other", device: " Agent " })).toBe("Agent");
    expect(originPillLabel({ kind: "other", device: "" })).toBe("");
  });

  it("shows the transcript toggle only for a voice request with an excerpt", () => {
    expect(
      hasTranscriptExcerpt({ kind: "voice", device: "MacBook", transcriptExcerpt: "clean" }),
    ).toBe(true);
    expect(hasTranscriptExcerpt({ kind: "voice", device: "MacBook" })).toBe(false);
    expect(hasTranscriptExcerpt({ kind: "voice", device: "MacBook", transcriptExcerpt: " " })).toBe(
      false,
    );
    expect(
      hasTranscriptExcerpt({ kind: "manual", device: "MacBook", transcriptExcerpt: "clean" }),
    ).toBe(false);
  });

  it("appends & Send to the approve label only once a note is typed", () => {
    const summary = { selectedCount: 2, totalCount: 4 };
    expect(approveButtonLabel(summary, "")).toBe("Approve 2 of 4");
    expect(approveButtonLabel(summary, "   ")).toBe("Approve 2 of 4");
    expect(approveButtonLabel(summary, "keep logs")).toBe("Approve 2 of 4 & Send");
  });
});

describe("destructive decision", () => {
  it("reports exactly what was ticked, per member, and the trimmed note", () => {
    let selection = initialDestructiveSelection(items);
    selection = toggleDestructiveItem(items, selection, "cache");
    selection = toggleDestructiveMember(items, selection, "worktrees", "w2");
    expect(buildDestructiveDecision(items, selection, "  only the old ones  ")).toEqual({
      approvedItemIds: ["worktrees", "logs", "tmp"],
      approvedMemberIds: { worktrees: ["w1", "w3"] },
      skippedItemIds: ["cache"],
      note: "only the old ones",
    });
  });

  it("sends no note when the textarea is empty", () => {
    const decision = buildDestructiveDecision(items, initialDestructiveSelection(items), " ");
    expect(decision.note).toBeNull();
  });
});
