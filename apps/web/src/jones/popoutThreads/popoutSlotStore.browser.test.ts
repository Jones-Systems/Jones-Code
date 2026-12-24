import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { POPOUT_SLOTS_STORAGE_KEY, usePopoutSlotStore } from "./popoutSlotStore";
import { threadSlot, workstreamSlot } from "./popoutSlots";

const env = EnvironmentId.make("environment-local");
const a = scopeThreadRef(env, ThreadId.make("thread-a"));
const b = scopeThreadRef(env, ThreadId.make("thread-b"));

function saved(): unknown {
  const raw = localStorage.getItem(POPOUT_SLOTS_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

function save(state: unknown, version = 1) {
  localStorage.setItem(POPOUT_SLOTS_STORAGE_KEY, JSON.stringify({ state, version }));
}

function resetStore() {
  localStorage.removeItem(POPOUT_SLOTS_STORAGE_KEY);
  usePopoutSlotStore.setState({ left: null, right: null });
}

/** Starts a test from an empty store and storage, and leaves them empty. */
function cleanStore() {
  resetStore();
  return { [Symbol.dispose]: resetStore };
}

describe("pop-out slot store", () => {
  it("starts with both gutters empty", () => {
    using _store = cleanStore();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });
  });

  it("opens, closes and swaps through its actions", () => {
    using _store = cleanStore();
    const { openThreadInSlot, closeSlot, swapSlots } = usePopoutSlotStore.getState();
    openThreadInSlot("left", a);
    openThreadInSlot("right", b);
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(a),
      right: threadSlot(b),
    });
    swapSlots();
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(b),
      right: threadSlot(a),
    });
    closeSlot("left");
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: threadSlot(a) });
  });

  it("moves a thread that is in the other slot instead of duplicating it", () => {
    using _store = cleanStore();
    const { openThreadInSlot } = usePopoutSlotStore.getState();
    openThreadInSlot("right", a);
    openThreadInSlot("left", a);
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: threadSlot(a), right: null });
  });

  it("does not notify subscribers when an action changes nothing", () => {
    using _store = cleanStore();
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    let notified = 0;
    const unsubscribe = usePopoutSlotStore.subscribe(() => (notified += 1));
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().closeSlot("right");
    unsubscribe();
    expect(notified).toBe(0);
  });
});

describe("persistence", () => {
  it("saves each slot as a tagged thread under the versioned key", () => {
    using _store = cleanStore();
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    usePopoutSlotStore.getState().openThreadInSlot("right", b);
    expect(saved()).toEqual({
      state: {
        left: { kind: "thread", ref: { environmentId: env, threadId: "thread-a" } },
        right: { kind: "thread", ref: { environmentId: env, threadId: "thread-b" } },
      },
      version: 1,
    });
  });

  it("saves only the slots, never the actions", () => {
    using _store = cleanStore();
    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    expect(Object.keys((saved() as { state: object }).state).toSorted()).toEqual(["left", "right"]);
  });

  it("restores the slots after a reload", async () => {
    using _store = cleanStore();
    save({
      left: { kind: "thread", ref: a },
      right: { kind: "thread", ref: b },
    });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: threadSlot(a),
      right: threadSlot(b),
    });
  });

  it("empties a corrupt slot and keeps its neighbour", async () => {
    using _store = cleanStore();
    save({
      left: { kind: "thread", ref: { environmentId: 4 } },
      right: { kind: "thread", ref: b },
    });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: threadSlot(b) });
  });

  it("drops a slot of a kind a newer build saved", async () => {
    using _store = cleanStore();
    save({
      left: { kind: "board", boardId: "w1" },
      right: { kind: "thread", ref: a },
    });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: threadSlot(a) });
  });

  it("restores a saved Workstream with its pick and sidebar choice", async () => {
    using _store = cleanStore();
    save({
      left: { kind: "workstream", workstreamId: "ws-1", selectedThreadRef: b, sidebarOpen: false },
      right: { kind: "workstream", workstreamId: "ws-2" },
    });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: { ...workstreamSlot("ws-1", b), sidebarOpen: false },
      right: workstreamSlot("ws-2"),
    });
  });

  it("keeps a saved Workstream without a malformed pick or sidebar choice", async () => {
    using _store = cleanStore();
    save({
      left: { kind: "workstream", workstreamId: "ws-1", selectedThreadRef: "junk", sidebarOpen: 1 },
      right: { kind: "workstream", workstreamId: 7 },
    });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({
      left: workstreamSlot("ws-1"),
      right: null,
    });
  });

  it("saves a Workstream slot and the pick made in it", () => {
    using _store = cleanStore();
    const { openWorkstreamInSlot, selectWorkstreamThread } = usePopoutSlotStore.getState();
    openWorkstreamInSlot("left", "ws-1");
    selectWorkstreamThread("left", "ws-1", b);
    expect(saved()).toMatchObject({ state: { left: workstreamSlot("ws-1", b), right: null } });
  });

  it("restores a thread saved in both slots in one", async () => {
    using _store = cleanStore();
    save({ left: { kind: "thread", ref: a }, right: { kind: "thread", ref: a } });
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: threadSlot(a), right: null });
  });

  it("validates a record from another version too", async () => {
    using _store = cleanStore();
    save({ left: "junk", right: { kind: "thread", ref: b } }, 0);
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: threadSlot(b) });
  });

  it("starts empty from storage that is not JSON, and later saves repair it", async () => {
    using _store = cleanStore();
    localStorage.setItem(POPOUT_SLOTS_STORAGE_KEY, "{not json");
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });

    usePopoutSlotStore.getState().openThreadInSlot("left", a);
    expect(saved()).toMatchObject({ state: { left: { kind: "thread" } } });
  });

  it("starts empty from storage that is not an object", async () => {
    using _store = cleanStore();
    save("left");
    await usePopoutSlotStore.persist.rehydrate();
    expect(usePopoutSlotStore.getState()).toMatchObject({ left: null, right: null });
  });
});
