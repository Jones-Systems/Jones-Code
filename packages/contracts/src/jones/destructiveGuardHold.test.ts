import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DESTRUCTIVE_GUARD_MAX_TTL_SECONDS,
  DestructiveGuardHold,
  DestructiveGuardHoldError,
  DestructiveGuardHoldResolution,
  DestructiveGuardProposal,
} from "./destructiveGuardHold.ts";

const decodeDestructiveGuardHold = Schema.decodeSync(DestructiveGuardHold);
const encodeDestructiveGuardHold = Schema.encodeSync(DestructiveGuardHold);
const decodeUnknownDestructiveGuardHold = Schema.decodeUnknownSync(DestructiveGuardHold);
const decodeDestructiveGuardHoldResolution = Schema.decodeSync(DestructiveGuardHoldResolution);
const decodeUnknownDestructiveGuardProposal = Schema.decodeUnknownSync(DestructiveGuardProposal);

const digest = "a".repeat(64);
const hold = {
  holdId: "hold-1",
  revision: 1,
  environmentId: "env-1",
  threadId: "thread-1",
  status: "pending",
  createdAt: "2026-12-06T12:00:00.000Z",
  expiresAt: "2026-12-06T13:00:00.000Z",
  origin: { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true },
  transcriptExcerpt: "clean up the finished worktrees",
  items: [
    {
      itemId: "merged-worktrees",
      effectDigest: digest,
      title: "Remove 3 merged worktrees",
      shortExplanation: "Their branches are merged and pushed.",
      reversibility: "recoverable",
      expectedRemovedBytes: 1_910_000_000,
      expectedRemovedSummary: "~1.78 GB",
      members: [
        { memberId: "w1", effectDigest: digest, label: "feat-a", defaultSelected: true },
        { memberId: "w2", effectDigest: digest, label: "feat-b", meta: "merged" },
      ],
    },
    {
      itemId: "unpushed",
      effectDigest: digest,
      title: "Remove feat-c",
      shortExplanation: "It has commits that exist nowhere else.",
      reversibility: "irreversible",
      riskLabel: "Unpushed",
    },
  ],
} as const;

describe("DestructiveGuardHold", () => {
  it("round-trips a batched hold with a member group and a distinct-risk item", () => {
    const decoded = decodeDestructiveGuardHold(hold);
    expect(encodeDestructiveGuardHold(decoded)).toEqual(hold);
  });

  it("rejects a digest that is not lowercase SHA-256 hex", () => {
    for (const bad of ["abc", "A".repeat(64), "g".repeat(64)])
      expect(() =>
        decodeDestructiveGuardHold({
          ...hold,
          items: [{ ...hold.items[1], effectDigest: bad }],
        }),
      ).toThrow();
  });

  it("requires at least one item and a known status and reversibility", () => {
    const decode = decodeUnknownDestructiveGuardHold;
    expect(() => decode({ ...hold, items: [] })).toThrow();
    expect(() => decode({ ...hold, status: "approved" })).toThrow();
    expect(() =>
      decode({ ...hold, items: [{ ...hold.items[1], reversibility: "maybe" }] }),
    ).toThrow();
  });

  it("carries no speaker-verification field in its origin", () => {
    const decoded = decodeUnknownDestructiveGuardHold({
      ...hold,
      origin: { ...hold.origin, speakerVerified: false },
    });
    expect(Object.keys(decoded.origin).toSorted()).toEqual(["channel", "isVoice", "originLabel"]);
  });

  it("keeps a voice excerpt short", () => {
    expect(() =>
      decodeDestructiveGuardHold({ ...hold, transcriptExcerpt: "x".repeat(281) }),
    ).toThrow();
  });
});

describe("DestructiveGuardHoldResolution", () => {
  it("accepts a partial approval with a member subset, a note and no attachments", () => {
    const resolution = {
      holdId: "hold-1",
      revision: 1,
      approvedItemIds: ["merged-worktrees"],
      approvedMemberIdsByItem: { "merged-worktrees": ["w1"] },
      skippedItemIds: ["unpushed"],
      note: "Keep feat-c until I push it.",
    };
    expect(decodeDestructiveGuardHoldResolution(resolution)).toEqual(resolution);
  });

  it("requires the revision to be positive", () => {
    expect(() =>
      decodeDestructiveGuardHoldResolution({
        holdId: "hold-1",
        revision: 0,
        approvedItemIds: [],
        skippedItemIds: [],
      }),
    ).toThrow();
  });
});

describe("DestructiveGuardProposal", () => {
  const proposal = {
    items: [
      {
        itemId: "i1",
        effect: { action: "remove-worktree", path: "/tmp/a" },
        title: "Remove a",
        shortExplanation: "Merged.",
        reversibility: "recoverable",
      },
    ],
  };

  it("decodes a minimal proposal", () => {
    expect(decodeUnknownDestructiveGuardProposal(proposal)).toEqual(proposal);
  });

  it("caps the lifetime and requires an item", () => {
    const decode = decodeUnknownDestructiveGuardProposal;
    expect(() =>
      decode({ ...proposal, ttlSeconds: DESTRUCTIVE_GUARD_MAX_TTL_SECONDS + 1 }),
    ).toThrow();
    expect(() => decode({ ...proposal, items: [] })).toThrow();
  });
});

describe("DestructiveGuardHoldError", () => {
  it("never claims a speaker check and explains an ended hold", () => {
    const ended = new DestructiveGuardHoldError({ code: "hold_not_pending", status: "resolved" });
    expect(ended.message).toContain("resolved");
    for (const code of [
      "hold_not_found",
      "stale_revision",
      "resolver_not_permitted",
      "request_conflict",
      "storage_unavailable",
    ] as const)
      expect(new DestructiveGuardHoldError({ code }).message.toLowerCase()).not.toContain(
        "speaker",
      );
  });
});
