import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  closePopoutSlot,
  EMPTY_POPOUT_SLOTS,
  isSameThread,
  openProfileInSlot,
  openThreadInSlot,
  openWorkstreamInSlot,
  popoutSlotThreadRef,
  popoutSlotWorkstreamId,
  profileSlot,
  resolvePopoutSlotPresence,
  sanitizePopoutSlots,
  selectProfileThread,
  selectWorkstreamThread,
  setProfileSidebarOpen,
  setWorkstreamSidebarOpen,
  slotHoldingThread,
  slotHoldingWorkstream,
  swapPopoutSlots,
  threadSlot,
  workstreamSlot,
  type PopoutSlots,
} from "./popoutSlots";

const env = EnvironmentId.make("environment-local");
const a = scopeThreadRef(env, ThreadId.make("thread-a"));
const b = scopeThreadRef(env, ThreadId.make("thread-b"));
const c = scopeThreadRef(env, ThreadId.make("thread-c"));
const otherEnvA = scopeThreadRef(
  EnvironmentId.make("environment-remote"),
  ThreadId.make("thread-a"),
);

describe("tagged slots", () => {
  it("holds a thread under the `thread` kind and copies only its identity", () => {
    const slot = threadSlot({ ...a, extra: "dropped" } as typeof a);
    expect(slot).toEqual({ kind: "thread", ref: { environmentId: env, threadId: "thread-a" } });
  });

  it("tells threads apart by environment as well as id", () => {
    expect(isSameThread(a, scopeThreadRef(env, ThreadId.make("thread-a")))).toBe(true);
    expect(isSameThread(a, otherEnvA)).toBe(false);
    expect(isSameThread(a, null)).toBe(false);
    expect(isSameThread(null, null)).toBe(false);
  });
});

describe("openThreadInSlot", () => {
  it("opens a thread in either slot without touching the other", () => {
    const left = openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a);
    expect(left).toEqual({ left: threadSlot(a), right: null });
    expect(openThreadInSlot(left, "right", b)).toEqual({
      left: threadSlot(a),
      right: threadSlot(b),
    });
  });

  it("replaces the thread in a slot", () => {
    const slots = openThreadInSlot(openThreadInSlot(EMPTY_POPOUT_SLOTS, "right", a), "right", b);
    expect(slots).toEqual({ left: null, right: threadSlot(b) });
  });

  it("changes nothing when the slot already shows the thread", () => {
    const slots = openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a);
    expect(openThreadInSlot(slots, "left", a)).toBe(slots);
  });

  it("moves a thread from the other slot into an empty one, so it is never in both", () => {
    const slots = openThreadInSlot(openThreadInSlot(EMPTY_POPOUT_SLOTS, "right", a), "left", a);
    expect(slots).toEqual({ left: threadSlot(a), right: null });
  });

  it("trades places with the thread that holds the slot, so neither is lost", () => {
    const both: PopoutSlots = { left: threadSlot(a), right: threadSlot(b) };
    expect(openThreadInSlot(both, "left", b)).toEqual({
      left: threadSlot(b),
      right: threadSlot(a),
    });
    expect(openThreadInSlot(both, "right", a)).toEqual({
      left: threadSlot(b),
      right: threadSlot(a),
    });
  });

  it("never puts one thread in both slots across any sequence of opens", () => {
    let slots: PopoutSlots = EMPTY_POPOUT_SLOTS;
    for (const [slot, ref] of [
      ["left", a],
      ["right", a],
      ["left", b],
      ["right", b],
      ["left", c],
      ["right", c],
      ["left", a],
    ] as const) {
      slots = openThreadInSlot(slots, slot, ref);
      expect(
        slots.left !== null &&
          isSameThread(popoutSlotThreadRef(slots.left), popoutSlotThreadRef(slots.right)),
      ).toBe(false);
    }
  });

  it("treats the same id in another environment as another thread", () => {
    const slots = openThreadInSlot(
      openThreadInSlot(EMPTY_POPOUT_SLOTS, "left", a),
      "right",
      otherEnvA,
    );
    expect(slots).toEqual({ left: threadSlot(a), right: threadSlot(otherEnvA) });
  });
});

describe("closePopoutSlot and swapPopoutSlots", () => {
  const both: PopoutSlots = { left: threadSlot(a), right: threadSlot(b) };

  it("clears only the named slot", () => {
    expect(closePopoutSlot(both, "left")).toEqual({ left: null, right: threadSlot(b) });
    expect(closePopoutSlot(both, "right")).toEqual({ left: threadSlot(a), right: null });
  });

  it("changes nothing when the slot is already empty", () => {
    const slots = closePopoutSlot(both, "left");
    expect(closePopoutSlot(slots, "left")).toBe(slots);
  });

  it("swaps the two slots, an empty one included", () => {
    expect(swapPopoutSlots(both)).toEqual({ left: threadSlot(b), right: threadSlot(a) });
    expect(swapPopoutSlots({ left: threadSlot(a), right: null })).toEqual({
      left: null,
      right: threadSlot(a),
    });
    expect(swapPopoutSlots(EMPTY_POPOUT_SLOTS)).toBe(EMPTY_POPOUT_SLOTS);
  });

  it("finds the slot that holds a thread", () => {
    expect(slotHoldingThread(both, a)).toBe("left");
    expect(slotHoldingThread(both, b)).toBe("right");
    expect(slotHoldingThread(both, c)).toBeNull();
  });
});

describe("sanitizePopoutSlots", () => {
  it("reads saved slots back", () => {
    expect(
      sanitizePopoutSlots({ left: { kind: "thread", ref: a }, right: { kind: "thread", ref: b } }),
    ).toEqual({ left: threadSlot(a), right: threadSlot(b) });
  });

  it.each([null, undefined, 3, "left", [], true])("treats %s as empty", (value) => {
    expect(sanitizePopoutSlots(value)).toEqual(EMPTY_POPOUT_SLOTS);
  });

  it("keeps a good slot when its neighbour is corrupt", () => {
    const good = { kind: "thread", ref: a };
    expect(sanitizePopoutSlots({ left: "junk", right: good })).toEqual({
      left: null,
      right: threadSlot(a),
    });
    expect(
      sanitizePopoutSlots({ left: good, right: { kind: "thread", ref: { threadId: 7 } } }),
    ).toEqual({ left: threadSlot(a), right: null });
  });

  it("drops a kind this build does not know instead of guessing", () => {
    expect(
      sanitizePopoutSlots({
        left: { kind: "board", boardId: "w1" },
        right: { kind: "thread", ref: b },
      }),
    ).toEqual({ left: null, right: threadSlot(b) });
  });

  it("drops a slot with no kind or no ref", () => {
    expect(sanitizePopoutSlots({ left: { ref: a }, right: { kind: "thread" } })).toEqual(
      EMPTY_POPOUT_SLOTS,
    );
  });

  it("keeps a thread saved in both slots in the left one only", () => {
    expect(
      sanitizePopoutSlots({ left: { kind: "thread", ref: a }, right: { kind: "thread", ref: a } }),
    ).toEqual({ left: threadSlot(a), right: null });
  });
});

describe("Workstream slots", () => {
  const ws1 = workstreamSlot("ws-1");
  const ws2 = workstreamSlot("ws-2");

  it("holds a Workstream under its own kind and copies only the thread's identity", () => {
    expect(ws1).toEqual({ kind: "workstream", workstreamId: "ws-1" });
    expect(workstreamSlot("ws-1", { ...b, extra: "dropped" } as typeof b)).toEqual({
      kind: "workstream",
      workstreamId: "ws-1",
      selectedThreadRef: { environmentId: env, threadId: "thread-b" },
    });
    expect(workstreamSlot("ws-1", null)).toEqual(ws1);
  });

  it("reads a slot's thread or Workstream through the narrowing helpers", () => {
    expect(popoutSlotThreadRef(threadSlot(a))).toEqual(a);
    expect(popoutSlotThreadRef(ws1)).toBeNull();
    expect(popoutSlotThreadRef(null)).toBeNull();
    expect(popoutSlotWorkstreamId(ws1)).toBe("ws-1");
    expect(popoutSlotWorkstreamId(threadSlot(a))).toBeNull();
    expect(popoutSlotWorkstreamId(undefined)).toBeNull();
  });

  it("opens a Workstream in either slot without touching the other", () => {
    const left = openWorkstreamInSlot(EMPTY_POPOUT_SLOTS, "left", "ws-1");
    expect(left).toEqual({ left: ws1, right: null });
    expect(openWorkstreamInSlot(left, "right", "ws-2")).toEqual({ left: ws1, right: ws2 });
  });

  it("replaces whatever the slot held, a thread included", () => {
    const slots = openWorkstreamInSlot({ left: threadSlot(a), right: null }, "left", "ws-1");
    expect(slots).toEqual({ left: ws1, right: null });
    expect(openThreadInSlot(slots, "left", b)).toEqual({ left: threadSlot(b), right: null });
  });

  it("changes nothing when the slot already shows the Workstream", () => {
    const slots = openWorkstreamInSlot(EMPTY_POPOUT_SLOTS, "left", "ws-1");
    expect(openWorkstreamInSlot(slots, "left", "ws-1")).toBe(slots);
  });

  it("trades places with the other slot's Workstream, keeping what each remembered", () => {
    const picked = workstreamSlot("ws-1", b);
    const slots: PopoutSlots = { left: threadSlot(a), right: picked };
    const moved = openWorkstreamInSlot(slots, "left", "ws-1");
    expect(moved).toEqual({ left: picked, right: threadSlot(a) });
    expect(slotHoldingWorkstream(moved, "ws-1")).toBe("left");
    // Moving into an empty slot is a plain move.
    expect(openWorkstreamInSlot({ left: null, right: picked }, "left", "ws-1")).toEqual({
      left: picked,
      right: null,
    });
  });

  it("never puts one Workstream in both slots across any sequence of opens", () => {
    let slots: PopoutSlots = EMPTY_POPOUT_SLOTS;
    for (const [slot, id] of [
      ["left", "ws-1"],
      ["right", "ws-1"],
      ["left", "ws-2"],
      ["right", "ws-2"],
      ["left", "ws-1"],
    ] as const) {
      slots = openWorkstreamInSlot(slots, slot, id);
      const ids = [popoutSlotWorkstreamId(slots.left), popoutSlotWorkstreamId(slots.right)].filter(
        (value) => value !== null,
      );
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("is not the home of the threads it shows, so a thread can still open beside it", () => {
    const slots: PopoutSlots = { left: workstreamSlot("ws-1", a), right: null };
    expect(slotHoldingThread(slots, a)).toBeNull();
    expect(openThreadInSlot(slots, "right", a)).toEqual({
      left: workstreamSlot("ws-1", a),
      right: threadSlot(a),
    });
  });

  it("finds the slot that holds a Workstream", () => {
    const slots: PopoutSlots = { left: ws2, right: threadSlot(a) };
    expect(slotHoldingWorkstream(slots, "ws-2")).toBe("left");
    expect(slotHoldingWorkstream(slots, "ws-1")).toBeNull();
  });

  describe("selectWorkstreamThread", () => {
    it("remembers the thread picked in the slot's Workstream", () => {
      const slots: PopoutSlots = { left: ws1, right: null };
      expect(selectWorkstreamThread(slots, "left", "ws-1", b)).toEqual({
        left: workstreamSlot("ws-1", b),
        right: null,
      });
    });

    it("changes nothing for the thread already picked", () => {
      const slots: PopoutSlots = { left: workstreamSlot("ws-1", b), right: null };
      expect(selectWorkstreamThread(slots, "left", "ws-1", b)).toBe(slots);
    });

    it("keeps the sidebar choice when it picks", () => {
      const slots = setWorkstreamSidebarOpen({ left: ws1, right: null }, "left", "ws-1", false);
      expect(selectWorkstreamThread(slots, "left", "ws-1", c).left).toEqual({
        kind: "workstream",
        workstreamId: "ws-1",
        sidebarOpen: false,
        selectedThreadRef: { environmentId: env, threadId: "thread-c" },
      });
    });

    it("ignores a pick that raced a swap or a close", () => {
      const swapped: PopoutSlots = { left: ws2, right: ws1 };
      expect(selectWorkstreamThread(swapped, "left", "ws-1", a)).toBe(swapped);
      const closed: PopoutSlots = { left: null, right: ws1 };
      expect(selectWorkstreamThread(closed, "left", "ws-1", a)).toBe(closed);
      const thread: PopoutSlots = { left: threadSlot(a), right: null };
      expect(selectWorkstreamThread(thread, "left", "ws-1", b)).toBe(thread);
    });

    it("keeps its pick when the Workstream trades places between the gutters", () => {
      const slots: PopoutSlots = { left: workstreamSlot("ws-1", b), right: ws2 };
      expect(swapPopoutSlots(slots)).toEqual({ left: ws2, right: workstreamSlot("ws-1", b) });
    });
  });

  describe("setWorkstreamSidebarOpen", () => {
    it("remembers the sidebar choice of the slot's Workstream", () => {
      expect(
        setWorkstreamSidebarOpen({ left: ws1, right: null }, "left", "ws-1", false).left,
      ).toEqual({ kind: "workstream", workstreamId: "ws-1", sidebarOpen: false });
    });

    it("changes nothing for a choice already made, or for another Workstream or kind", () => {
      const open = setWorkstreamSidebarOpen({ left: ws1, right: null }, "left", "ws-1", true);
      expect(setWorkstreamSidebarOpen(open, "left", "ws-1", true)).toBe(open);
      expect(setWorkstreamSidebarOpen(open, "left", "ws-2", false)).toBe(open);
      const thread: PopoutSlots = { left: threadSlot(a), right: null };
      expect(setWorkstreamSidebarOpen(thread, "left", "ws-1", false)).toBe(thread);
    });
  });
});

describe("sanitizePopoutSlots with Workstreams", () => {
  it("reads a saved Workstream with its remembered thread and sidebar choice", () => {
    expect(
      sanitizePopoutSlots({
        left: {
          kind: "workstream",
          workstreamId: "ws-1",
          selectedThreadRef: b,
          sidebarOpen: false,
        },
        right: { kind: "workstream", workstreamId: "ws-2" },
      }),
    ).toEqual({
      left: { kind: "workstream", workstreamId: "ws-1", selectedThreadRef: b, sidebarOpen: false },
      right: workstreamSlot("ws-2"),
    });
  });

  it("drops a Workstream with no usable id", () => {
    for (const workstreamId of [undefined, null, "", 7, {}]) {
      expect(sanitizePopoutSlots({ left: { kind: "workstream", workstreamId } })).toEqual(
        EMPTY_POPOUT_SLOTS,
      );
    }
  });

  it("forgets a malformed remembered field and keeps the Workstream and its other fields", () => {
    expect(
      sanitizePopoutSlots({
        left: {
          kind: "workstream",
          workstreamId: "ws-1",
          selectedThreadRef: { threadId: 7 },
          sidebarOpen: true,
        },
        right: {
          kind: "workstream",
          workstreamId: "ws-2",
          selectedThreadRef: b,
          sidebarOpen: "yes",
        },
      }),
    ).toEqual({
      left: { kind: "workstream", workstreamId: "ws-1", sidebarOpen: true },
      right: workstreamSlot("ws-2", b),
    });
  });

  it("keeps a slot saved before Workstreams existed", () => {
    expect(sanitizePopoutSlots({ left: { kind: "thread", ref: a }, right: null })).toEqual({
      left: threadSlot(a),
      right: null,
    });
  });

  it("keeps a Workstream saved in both slots in the left one only", () => {
    expect(
      sanitizePopoutSlots({
        left: { kind: "workstream", workstreamId: "ws-1", selectedThreadRef: a },
        right: { kind: "workstream", workstreamId: "ws-1" },
      }),
    ).toEqual({ left: workstreamSlot("ws-1", a), right: null });
  });

  it("lets a thread and a Workstream share the gutters, even when they show the same thread", () => {
    expect(
      sanitizePopoutSlots({
        left: { kind: "workstream", workstreamId: "ws-1", selectedThreadRef: a },
        right: { kind: "thread", ref: a },
      }),
    ).toEqual({ left: workstreamSlot("ws-1", a), right: threadSlot(a) });
  });

  it("does not let a corrupt Workstream cost the other slot", () => {
    expect(
      sanitizePopoutSlots({
        left: { kind: "workstream", workstreamId: "" },
        right: { kind: "thread", ref: b },
      }),
    ).toEqual({ left: null, right: threadSlot(b) });
  });
});

describe("resolvePopoutSlotPresence", () => {
  it("is empty with no slot", () => {
    expect(resolvePopoutSlotPresence(null, a)).toBe("empty");
  });

  it("is live while the main chat shows another thread or none", () => {
    expect(resolvePopoutSlotPresence(threadSlot(a), b)).toBe("live");
    expect(resolvePopoutSlotPresence(threadSlot(a), null)).toBe("live");
    expect(resolvePopoutSlotPresence(threadSlot(a), otherEnvA)).toBe("live");
  });

  it("is parked, never dropped, while the main chat shows the slot's thread", () => {
    const slot = threadSlot(a);
    expect(resolvePopoutSlotPresence(slot, a)).toBe("parked");
    // The slot is untouched, so the pop-out is live again once the main chat moves on.
    expect(resolvePopoutSlotPresence(slot, b)).toBe("live");
  });

  it("is always live for a Workstream, even while the main chat shows the thread it picked", () => {
    expect(resolvePopoutSlotPresence(workstreamSlot("ws-1", a), a)).toBe("live");
    expect(resolvePopoutSlotPresence(workstreamSlot("ws-1"), null)).toBe("live");
  });
});

describe("profile slots", () => {
  it("trades places with the other gutter and keeps what each remembered", () => {
    const work = { ...profileSlot("work", a), sidebarOpen: false };
    const slots: PopoutSlots = { left: work, right: workstreamSlot("ws", b) };
    expect(openProfileInSlot(slots, "right", "work")).toEqual({
      left: workstreamSlot("ws", b),
      right: work,
    });
    expect(openProfileInSlot(slots, "left", "work")).toBe(slots);
  });

  it("does not mistake a Workstream for the profile with the same ID", () => {
    const slots = openWorkstreamInSlot(EMPTY_POPOUT_SLOTS, "left", "same");
    expect(selectProfileThread(slots, "left", "same", a)).toBe(slots);
    expect(setProfileSidebarOpen(slots, "left", "same", false)).toBe(slots);
    expect(openProfileInSlot(slots, "right", "same")).toEqual({
      left: workstreamSlot("same"),
      right: profileSlot("same"),
    });
  });

  it("remembers the picked thread and sidebar only while the slot holds that profile", () => {
    const slots = openProfileInSlot(EMPTY_POPOUT_SLOTS, "left", "work");
    const picked = selectProfileThread(slots, "left", "work", a);
    expect(picked.left).toEqual(profileSlot("work", a));
    expect(selectProfileThread(picked, "left", "home", b)).toBe(picked);
    expect(setProfileSidebarOpen(picked, "left", "work", false).left).toEqual({
      ...profileSlot("work", a),
      sidebarOpen: false,
    });
  });

  it("reads a saved profile back, and drops one with no usable ID or a duplicate", () => {
    const saved = { ...profileSlot("work", a), sidebarOpen: true };
    expect(sanitizePopoutSlots({ left: saved, right: saved })).toEqual({
      left: saved,
      right: null,
    });
    expect(sanitizePopoutSlots({ left: { kind: "profile", profileId: "" }, right: null })).toEqual(
      EMPTY_POPOUT_SLOTS,
    );
  });

  it("is always live, even while the main chat shows the thread it picked", () => {
    expect(resolvePopoutSlotPresence(profileSlot("work", a), a)).toBe("live");
  });
});
