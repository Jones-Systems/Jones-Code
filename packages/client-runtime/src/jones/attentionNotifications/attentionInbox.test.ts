import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AttentionInboxItem,
  AttentionInboxSnapshot,
} from "@t3tools/contracts/jones/attentionInbox";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";

import { applyAttentionInboxEvent, type AttentionInboxState } from "./attentionInbox.ts";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");

function question(id: string, createdAt: string): AttentionInboxItem {
  return {
    environmentId,
    kind: "user_input",
    itemId: id,
    threadId: ThreadId.make(`thread-${id}`),
    threadTitle: `Thread ${id}`,
    projectId,
    createdAt,
    requestId: RuntimeRequestId.make(id),
    questionCount: 1,
  };
}

function guardHold(id: string, createdAt: string, revision = 1): AttentionInboxItem {
  const hold = {
    holdId: id,
    revision,
    environmentId,
    threadId: ThreadId.make(`thread-${id}`),
    status: "pending",
    createdAt,
    expiresAt: "2026-12-06T13:00:00.000Z",
    origin: { channel: "interactive_ui", originLabel: "MacBook", isVoice: false },
    items: [
      {
        itemId: "cache",
        effectDigest: "a".repeat(64),
        title: "Delete caches",
        shortExplanation: "Build caches only.",
        reversibility: "recoverable",
      },
    ],
  } as unknown as DestructiveGuardHold;
  return {
    environmentId,
    kind: "guard_hold",
    itemId: id,
    threadId: hold.threadId,
    threadTitle: `Thread ${id}`,
    projectId,
    createdAt,
    hold,
  };
}

function snapshot(revision: number, items: ReadonlyArray<AttentionInboxItem>) {
  const value: AttentionInboxSnapshot = {
    environmentId,
    revision,
    generatedAt: "2026-12-06T12:00:00.000Z",
    items,
  };
  return { type: "snapshot", snapshot: value } as const;
}

const ids = (state: AttentionInboxState | null) => state?.items.map((item) => item.itemId);

describe("applyAttentionInboxEvent", () => {
  it("takes a snapshot as the whole inbox, replacing anything held", () => {
    const first = applyAttentionInboxEvent(
      null,
      snapshot(5, [question("q1", "2026-12-06T10:00:00.000Z")]),
    );
    expect(first).toMatchObject({ environmentId: "env-1", revision: 5 });
    const again = applyAttentionInboxEvent(
      first,
      snapshot(2, [question("q2", "2026-12-06T11:00:00.000Z")]),
    );
    // A resubscription's snapshot wins even when its revision is lower (a restarted server).
    expect(ids(again)).toEqual(["q2"]);
    expect(again?.revision).toBe(2);
  });

  it("ignores a delta that arrives before any snapshot", () => {
    expect(
      applyAttentionInboxEvent(null, {
        type: "upsert",
        revision: 1,
        item: question("q1", "2026-12-06T10:00:00.000Z"),
      }),
    ).toBeNull();
  });

  it("adds an upserted item in the server's order: guard holds first, then the oldest", () => {
    let state = applyAttentionInboxEvent(
      null,
      snapshot(1, [
        question("q-early", "2026-12-06T09:00:00.000Z"),
        question("q-late", "2026-12-06T11:00:00.000Z"),
      ]),
    );
    state = applyAttentionInboxEvent(state, {
      type: "upsert",
      revision: 2,
      item: question("q-mid", "2026-12-06T10:00:00.000Z"),
    });
    state = applyAttentionInboxEvent(state, {
      type: "upsert",
      revision: 3,
      item: guardHold("hold", "2026-12-06T12:00:00.000Z"),
    });
    expect(ids(state)).toEqual(["hold", "q-early", "q-mid", "q-late"]);
    expect(state?.revision).toBe(3);
  });

  it("replaces an updated item in place, such as a hold at a new revision", () => {
    let state = applyAttentionInboxEvent(
      null,
      snapshot(1, [
        guardHold("hold", "2026-12-06T12:00:00.000Z", 1),
        question("q1", "2026-12-06T09:00:00.000Z"),
      ]),
    );
    state = applyAttentionInboxEvent(state, {
      type: "upsert",
      revision: 2,
      item: guardHold("hold", "2026-12-06T12:00:00.000Z", 2),
    });
    expect(ids(state)).toEqual(["hold", "q1"]);
    const hold = state?.items[0];
    expect(hold?.kind === "guard_hold" ? hold.hold.revision : null).toBe(2);
  });

  it("removes an item the server resolved, leaving the rest", () => {
    let state = applyAttentionInboxEvent(
      null,
      snapshot(1, [
        guardHold("hold", "2026-12-06T12:00:00.000Z"),
        question("q1", "2026-12-06T09:00:00.000Z"),
      ]),
    );
    state = applyAttentionInboxEvent(state, {
      type: "remove",
      revision: 2,
      key: { environmentId, kind: "guard_hold", itemId: "hold" },
    });
    expect(ids(state)).toEqual(["q1"]);
    // The same id under another kind is a different item.
    state = applyAttentionInboxEvent(state, {
      type: "remove",
      revision: 3,
      key: { environmentId, kind: "guard_hold", itemId: "q1" },
    });
    expect(ids(state)).toEqual(["q1"]);
  });

  it("applies every delta of one revision, and ignores one older than what it holds", () => {
    let state = applyAttentionInboxEvent(
      null,
      snapshot(4, [question("q1", "2026-12-06T09:00:00.000Z")]),
    );
    state = applyAttentionInboxEvent(state, {
      type: "upsert",
      revision: 5,
      item: question("q2", "2026-12-06T10:00:00.000Z"),
    });
    state = applyAttentionInboxEvent(state, {
      type: "remove",
      revision: 5,
      key: { environmentId, kind: "user_input", itemId: "q1" },
    });
    expect(ids(state)).toEqual(["q2"]);
    const stale = applyAttentionInboxEvent(state, {
      type: "remove",
      revision: 3,
      key: { environmentId, kind: "user_input", itemId: "q2" },
    });
    expect(stale).toBe(state);
  });
});
