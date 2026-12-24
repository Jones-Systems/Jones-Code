import { describe, expect, it } from "@effect/vitest";
import {
  DestructiveGuardHoldError,
  type DestructiveGuardHold,
} from "@t3tools/contracts/jones/destructiveGuardHold";

import {
  buildDestructiveDecision,
  initialDestructiveSelection,
  originPillLabel,
  toggleDestructiveItem,
  toggleDestructiveMember,
} from "./destructiveBatch.ts";
import {
  classifyGuardHoldFailure,
  guardHoldApproveResolution,
  guardHoldBatchView,
  guardHoldDenyAllResolution,
} from "./guardHold.ts";

const MB = 1024 * 1024;
const digest = (seed: string) => seed.repeat(64).slice(0, 64);

const hold = {
  holdId: "hold-1",
  revision: 3,
  environmentId: "env-1",
  threadId: "thread-1",
  status: "pending",
  createdAt: "2026-12-06T12:00:00.000Z",
  expiresAt: "2026-12-06T13:00:00.000Z",
  origin: { channel: "voice_ptt", originLabel: "MacBook", isVoice: true },
  transcriptExcerpt: "clean up the old worktrees",
  items: [
    {
      itemId: "caches",
      effectDigest: digest("a"),
      title: "Delete build caches",
      shortExplanation: "Rebuilt on the next build.",
      reversibility: "recoverable",
      expectedRemovedBytes: 400 * MB,
    },
    {
      itemId: "worktrees",
      effectDigest: digest("b"),
      title: "Remove stale worktrees",
      shortExplanation: "Merged branches only.",
      reversibility: "irreversible",
      members: [
        { memberId: "w1", effectDigest: digest("c"), label: "feat-a", expectedRemovedBytes: MB },
        {
          memberId: "w2",
          effectDigest: digest("d"),
          label: "feat-b",
          meta: "unpushed",
          expectedRemovedBytes: 2 * MB,
          defaultSelected: false,
        },
      ],
    },
    {
      itemId: "logs",
      effectDigest: digest("e"),
      title: "Truncate logs",
      shortExplanation: "Keeps the last week.",
      reversibility: "recoverable",
      riskLabel: "Shared",
      expectedRemovedSummary: "12 files",
      bullets: ["server.log", "desktop.log"],
    },
  ],
} as unknown as DestructiveGuardHold;

describe("guardHoldBatchView", () => {
  it("shows a hold's items with their sizes, explanations and risk", () => {
    const view = guardHoldBatchView(hold);
    expect(view.id).toBe("hold-1");
    expect(view.items.map((item) => [item.id, item.label, item.sizeBytes])).toEqual([
      ["caches", "Delete build caches", 400 * MB],
      // No size of its own: the sum of its members, all of which are known.
      ["worktrees", "Remove stale worktrees", 3 * MB],
      ["logs", "Truncate logs", null],
    ]);
    expect(view.items[0]?.description).toBe("Rebuilt on the next build.");
    expect(view.items[1]?.riskLabel).toBe("Irreversible");
    expect(view.items[2]?.riskLabel).toBe("Shared");
    expect(view.items[2]?.sizeSummary).toBe("12 files");
    expect(view.items[1]?.members?.[1]).toMatchObject({
      id: "w2",
      meta: "unpushed",
      defaultSelected: false,
    });
  });

  it("names the origin without a verdict, and keeps a transcript only for voice", () => {
    expect(guardHoldBatchView(hold).origin).toEqual({
      kind: "voice",
      device: "MacBook",
      transcriptExcerpt: "clean up the old worktrees",
    });
    const typed = {
      ...hold,
      origin: { channel: "mobile_ui", originLabel: "iPhone", isVoice: false },
    } as DestructiveGuardHold;
    expect(guardHoldBatchView(typed).origin).toEqual({ kind: "mobile", device: "iPhone" });
    const manual = {
      ...hold,
      origin: { channel: "interactive_ui", originLabel: "Mac mini", isVoice: false },
    } as DestructiveGuardHold;
    expect(guardHoldBatchView(manual).origin.kind).toBe("manual");
  });

  it("labels the origin pill once, whatever the server's label already says", () => {
    const pill = (origin: DestructiveGuardHold["origin"]) =>
      originPillLabel(guardHoldBatchView({ ...hold, origin } as DestructiveGuardHold).origin);
    // A run with no recorded lineage: the server labels it just "Manual".
    expect(pill({ channel: "interactive_ui", originLabel: "Manual", isVoice: false })).toBe(
      "Manual",
    );
    expect(
      pill({ channel: "interactive_ui", originLabel: "Manual · MacBook", isVoice: false }),
    ).toBe("Manual · MacBook");
    expect(pill({ channel: "interactive_ui", originLabel: "MacBook", isVoice: false })).toBe(
      "Manual · MacBook",
    );
    expect(pill({ channel: "voice_ptt", originLabel: "Voice · MacBook", isVoice: true })).toBe(
      "Voice · MacBook",
    );
    expect(pill({ channel: "mobile_ui", originLabel: "Mobile", isVoice: false })).toBe("Mobile");
  });

  it("never calls a scheduled, agent, queue or unattested request manual", () => {
    for (const [channel, originLabel] of [
      ["scheduled", "Scheduled"],
      ["mcp_agent", "Agent"],
      ["queue_cli", "Queue"],
      ["unattested", "Unattested"],
    ] as const) {
      const view = guardHoldBatchView({
        ...hold,
        origin: { channel, originLabel, isVoice: false },
      } as DestructiveGuardHold);
      expect(view.origin).toEqual({ kind: "other", device: originLabel });
      expect(originPillLabel(view.origin)).toBe(originLabel);
    }
  });

  it("starts a member the proposal did not select by default as skipped", () => {
    const view = guardHoldBatchView(hold);
    const selection = initialDestructiveSelection(view.items);
    expect(selection.get("worktrees")).toEqual(new Set(["w1"]));
  });
});

describe("guard hold resolutions", () => {
  it("approves in part at the shown revision, naming exactly the ticked members", () => {
    const view = guardHoldBatchView(hold);
    let selection = initialDestructiveSelection(view.items);
    selection = toggleDestructiveItem(view.items, selection, "logs");
    selection = toggleDestructiveMember(view.items, selection, "worktrees", "w2");
    const decision = buildDestructiveDecision(view.items, selection, "  keep feat-c  ");
    expect(guardHoldApproveResolution(hold, decision)).toEqual({
      holdId: "hold-1",
      revision: 3,
      approvedItemIds: ["caches", "worktrees"],
      approvedMemberIdsByItem: { worktrees: ["w1", "w2"] },
      skippedItemIds: ["logs"],
      note: "keep feat-c",
    });
  });

  it("names no members for a skipped item and sends no empty note", () => {
    const view = guardHoldBatchView(hold);
    let selection = initialDestructiveSelection(view.items);
    selection = toggleDestructiveMember(view.items, selection, "worktrees", "w1");
    const decision = buildDestructiveDecision(view.items, selection, "");
    expect(guardHoldApproveResolution(hold, decision)).toEqual({
      holdId: "hold-1",
      revision: 3,
      approvedItemIds: ["caches", "logs"],
      skippedItemIds: ["worktrees"],
    });
  });

  it("denies everything, with the note when there is one", () => {
    expect(guardHoldDenyAllResolution(hold, "not now")).toEqual({
      holdId: "hold-1",
      revision: 3,
      approvedItemIds: [],
      skippedItemIds: ["caches", "worktrees", "logs"],
      note: "not now",
    });
    expect(guardHoldDenyAllResolution(hold, "   ")).not.toHaveProperty("note");
    expect(guardHoldDenyAllResolution(hold, null)).not.toHaveProperty("note");
  });
});

describe("classifyGuardHoldFailure", () => {
  it("treats a hold that ended or vanished as gone, and a stale revision as changed", () => {
    expect(
      classifyGuardHoldFailure(
        new DestructiveGuardHoldError({ code: "hold_not_pending", status: "resolved" }),
      ),
    ).toBe("ended");
    expect(
      classifyGuardHoldFailure(new DestructiveGuardHoldError({ code: "hold_not_found" })),
    ).toBe("ended");
    expect(
      classifyGuardHoldFailure(new DestructiveGuardHoldError({ code: "stale_revision" })),
    ).toBe("changed");
  });

  it("keeps the card for anything else", () => {
    expect(
      classifyGuardHoldFailure(new DestructiveGuardHoldError({ code: "resolver_not_permitted" })),
    ).toBe("failed");
    expect(classifyGuardHoldFailure(new Error("socket closed"))).toBe("failed");
    expect(classifyGuardHoldFailure("boom")).toBe("failed");
  });
});
