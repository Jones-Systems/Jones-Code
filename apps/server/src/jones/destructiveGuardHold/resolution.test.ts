import { assert, describe, it } from "@effect/vitest";
import {
  DestructiveGuardHold,
  DestructiveGuardHoldId,
  type DestructiveGuardHoldResolution,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Schema from "effect/Schema";

import { planResolution } from "./resolution.ts";
import { guardResultMessageText } from "./resultMessage.ts";

const decodeDestructiveGuardHold = Schema.decodeSync(DestructiveGuardHold);
const encodeDestructiveGuardHold = Schema.encodeSync(DestructiveGuardHold);

const digest = (seed: string) => seed.repeat(64).slice(0, 64);

const hold = Schema.decodeSync(DestructiveGuardHold)({
  holdId: "hold-1",
  revision: 2,
  environmentId: "env-1",
  threadId: "thread-1",
  status: "pending",
  createdAt: "2026-12-06T12:00:00.000Z",
  expiresAt: "2026-12-06T13:00:00.000Z",
  origin: { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true },
  items: [
    {
      itemId: "merged",
      effectDigest: digest("a"),
      title: "Remove 3 merged worktrees",
      shortExplanation: "Merged and pushed.",
      reversibility: "recoverable",
      members: [
        { memberId: "w1", effectDigest: digest("1"), label: "feat-a" },
        { memberId: "w2", effectDigest: digest("2"), label: "feat-b" },
        { memberId: "w3", effectDigest: digest("3"), label: "feat-c" },
      ],
    },
    {
      itemId: "unpushed",
      effectDigest: digest("b"),
      title: "Remove feat-d",
      shortExplanation: "It has commits that exist nowhere else.",
      reversibility: "irreversible",
      riskLabel: "Unpushed",
    },
  ],
});

const answer = (
  patch: Partial<DestructiveGuardHoldResolution>,
): DestructiveGuardHoldResolution => ({
  holdId: hold.holdId,
  revision: hold.revision,
  approvedItemIds: ["merged"],
  approvedMemberIdsByItem: { merged: ["w1", "w3"] },
  skippedItemIds: ["unpushed"],
  ...patch,
});

const at = "2026-12-06T12:30:00.000Z";

const rejected = (patch: Partial<DestructiveGuardHoldResolution>) => {
  const plan = planResolution(hold, answer(patch), at);
  assert.isFalse(plan.ok);
  return plan.ok ? undefined : plan;
};

describe("planResolution", () => {
  it("accepts a partial approval: a member subset of one item, the other item skipped", () => {
    const plan = planResolution(hold, answer({ note: "  Keep feat-d until I push it.  " }), at);
    assert.isTrue(plan.ok);
    if (!plan.ok) return;
    assert.deepStrictEqual(plan.decision, {
      approvedItemIds: ["merged"],
      approvedMemberIdsByItem: { merged: ["w1", "w3"] },
      skippedItemIds: ["unpushed"],
      note: "Keep feat-d until I push it.",
      resolvedAt: at,
    });
  });

  it("accepts approving an item that has no members, and drops a blank note", () => {
    const plan = planResolution(
      hold,
      answer({
        approvedItemIds: ["merged", "unpushed"],
        approvedMemberIdsByItem: { merged: ["w1", "w2", "w3"] },
        skippedItemIds: [],
        note: "   ",
      }),
      at,
    );
    assert.isTrue(plan.ok);
    if (plan.ok) assert.notProperty(plan.decision, "note");
  });

  it("accepts skipping everything", () => {
    const plan = planResolution(
      hold,
      answer({
        approvedItemIds: [],
        approvedMemberIdsByItem: {},
        skippedItemIds: ["merged", "unpushed"],
      }),
      at,
    );
    assert.isTrue(plan.ok);
    if (plan.ok) assert.notProperty(plan.decision, "approvedMemberIdsByItem");
  });

  it("rejects an answer for a revision that is not current", () => {
    assert.strictEqual(rejected({ revision: 1 })?.code, "stale_revision");
    assert.strictEqual(rejected({ revision: 3 })?.code, "stale_revision");
  });

  it("rejects an answer that names a different hold", () => {
    assert.strictEqual(
      rejected({ holdId: DestructiveGuardHoldId.make("other") })?.code,
      "invalid_resolution",
    );
  });

  it("requires every item to be approved or skipped exactly once", () => {
    assert.strictEqual(rejected({ skippedItemIds: [] })?.code, "invalid_resolution");
    assert.strictEqual(
      rejected({ skippedItemIds: ["unpushed", "merged"] })?.code,
      "invalid_resolution",
    );
    assert.strictEqual(
      rejected({ approvedItemIds: ["merged", "merged"], skippedItemIds: [] })?.code,
      "invalid_resolution",
    );
  });

  it("rejects an item the hold does not list", () => {
    assert.strictEqual(
      rejected({ skippedItemIds: ["unpushed", "invented"] })?.code,
      "invalid_resolution",
    );
  });

  it("rejects members that are missing, empty, repeated, unknown or chosen for a skipped item", () => {
    const withoutMembers = planResolution(
      hold,
      {
        holdId: hold.holdId,
        revision: hold.revision,
        approvedItemIds: ["merged"],
        skippedItemIds: ["unpushed"],
      },
      at,
    );
    assert.isFalse(withoutMembers.ok);
    assert.strictEqual(withoutMembers.ok ? undefined : withoutMembers.code, "invalid_resolution");
    assert.strictEqual(
      rejected({ approvedMemberIdsByItem: { merged: [] } })?.code,
      "invalid_resolution",
    );
    assert.strictEqual(
      rejected({ approvedMemberIdsByItem: { merged: ["w1", "w1"] } })?.code,
      "invalid_resolution",
    );
    assert.strictEqual(
      rejected({ approvedMemberIdsByItem: { merged: ["w9"] } })?.code,
      "invalid_resolution",
    );
    assert.strictEqual(
      rejected({ approvedMemberIdsByItem: { merged: ["w1"], unpushed: ["w1"] } })?.code,
      "invalid_resolution",
    );
    assert.strictEqual(
      rejected({
        approvedItemIds: ["unpushed"],
        skippedItemIds: ["merged"],
        approvedMemberIdsByItem: { merged: ["w1"] },
      })?.code,
      "invalid_resolution",
    );
  });
});

describe("guardResultMessageText", () => {
  const resolved = decodeDestructiveGuardHold({
    ...encodeDestructiveGuardHold(hold),
    status: "resolved",
    decision: {
      approvedItemIds: ["merged"],
      approvedMemberIdsByItem: { merged: ["w1", "w3"] },
      skippedItemIds: ["unpushed"],
      note: "Keep feat-d until I push it.",
      resolvedAt: at,
    },
  });

  it("lists the approved members' digests, the skipped digests and the note", () => {
    const text = guardResultMessageText(resolved);
    const json = JSON.parse(text.slice(text.indexOf("```json") + 7, text.lastIndexOf("```")));
    assert.deepStrictEqual(json.approved, [
      {
        itemId: "merged",
        effectDigest: digest("a"),
        members: [
          { memberId: "w1", effectDigest: digest("1") },
          { memberId: "w3", effectDigest: digest("3") },
        ],
      },
    ]);
    assert.deepStrictEqual(json.skipped, [{ itemId: "unpushed", effectDigest: digest("b") }]);
    assert.include(text, "Note from M Jones: Keep feat-d until I push it.");
    assert.notInclude(text, "w2");
  });

  it("says nothing was approved when the hold expired", () => {
    const expired = decodeDestructiveGuardHold({
      ...encodeDestructiveGuardHold(hold),
      status: "expired",
    });
    const text = guardResultMessageText(expired);
    assert.include(text, "nothing was approved");
    const json = JSON.parse(text.slice(text.indexOf("```json") + 7, text.lastIndexOf("```")));
    assert.deepStrictEqual(json.approved, []);
    assert.lengthOf(json.skipped, 2);
  });
});
