import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  groupPersonalThreads,
  personalThreadKey,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsFailure,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PersonalWorkstreamAssignment } from "@t3tools/contracts/jones/workstreamsPersonal";
import { describe, expect, it, vi } from "vite-plus/test";

import { orderPersonalActiveThreads } from "./personalPresentation";
import {
  orderSafeWrites,
  placePersonalThread,
  type PersonalThreadPlacementInput,
} from "./personalThreadPlacement";
import { reorderPersonalGroupPin } from "./sidebarThreadDrop";

const primaryEnvironment = EnvironmentId.make("placement-env");
const at = "2026-11-16T12:00:00.000Z";
const shellKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const failure: PersonalWorkstreamsFailure = {
  action: "assign",
  reason: "changed_elsewhere",
  environmentId: primaryEnvironment,
  dedupeKey: "assign:moved:changed_elsewhere",
};

function fixture(
  ids: readonly string[] = ["u1", "a1", "b1", "moved", "a2", "u2"],
  initialGroups: ReadonlyArray<readonly [string, string]> = [
    ["a1", "a"],
    ["a2", "a"],
    ["b1", "b"],
  ],
  pinnedId?: string,
  movedId = "moved",
  environmentId = primaryEnvironment,
) {
  let rows = ids.map(
    (id, index) =>
      ({
        environmentId,
        id: ThreadId.make(id),
        createdAt: new Date(Date.UTC(2026, 0, 20 - index)).toISOString(),
        pinnedAt: id === pinnedId ? at : null,
        activeOrderKey: null,
      }) as EnvironmentThreadShell,
  );
  const assignments = new Map<string, PersonalWorkstreamAssignment>(
    initialGroups.map(([id, workstreamId]) => [
      personalThreadKey({ environmentId, id: ThreadId.make(id) }),
      { threadId: ThreadId.make(id), workstreamId, revision: 1, updatedAt: at },
    ]),
  );
  const state: PersonalWorkstreamsState = {
    workstreams: ["a", "b", "empty"].map((id) => ({
      id,
      name: id,
      lifecycle: "active",
      color: null,
      orderKey: id,
      createdAt: at,
      updatedAt: at,
    })),
    environments: [{ environmentId, status: "ready", confirmed: true, workstreamCount: 3 }],
    assignmentsByThreadKey: assignments,
    pendingThreadKeys: new Set(),
    canCreate: true,
  };
  const assignmentWrites: Array<string | null> = [];
  const orderWrites: Array<{ id: string; orderKey: string }> = [];
  const assignmentFailures: PersonalWorkstreamsFailure[] = [];
  const positionFailures: Array<{ assignmentSaved: boolean; cause: unknown }> = [];
  const positionRejections: undefined[] = [];
  const denied = new Set<string>();
  let assignAllowed = true;
  let rejectAssignment = false;
  let assignmentError: Error | undefined;
  let failOrderAt = Number.POSITIVE_INFINITY;
  let throwOrderAt = Number.POSITIVE_INFINITY;
  let revokeAfterWrites = Number.POSITIVE_INFINITY;
  let revokeAfterAssignment = false;
  let orderAttempts = 0;
  const row = (id: string) => rows.find((thread) => thread.id === id)!;
  const activeRows = () => orderPersonalActiveThreads(rows.filter((thread) => !thread.pinnedAt));
  const canOperate = (threads: readonly EnvironmentThreadShell[]) =>
    orderWrites.length < revokeAfterWrites &&
    !(revokeAfterAssignment && assignmentWrites.length > 0) &&
    threads.every((thread) => !denied.has(thread.id));
  const controller: Pick<PersonalWorkstreamsController, "assign" | "canAssign"> = {
    canAssign: () => assignAllowed,
    assign: async (thread, workstreamId) => {
      if (assignmentError) throw assignmentError;
      if (rejectAssignment) return { ok: false, failure };
      assignmentWrites.push(workstreamId);
      assignments.set(personalThreadKey(thread), {
        threadId: thread.id,
        workstreamId,
        revision: 2,
        updatedAt: at,
      });
      return { ok: true, value: undefined };
    },
  };
  const input = (
    destinationId: string | null,
    neighborId: string | null,
    after = false,
    overrides: Partial<PersonalThreadPlacementInput> = {},
  ): PersonalThreadPlacementInput => ({
    thread: row(movedId),
    destinationId,
    neighbor: neighborId === null ? null : row(neighborId),
    after,
    state,
    savedOrder: { state, readRoster: () => rows },
    activeThreads: activeRows(),
    orderRoster: rows,
    // Raw stored keys: the planner keys every planned member by its sort key (see N4).
    activeKeysById: new Map(rows.map((thread) => [shellKey(thread), thread.activeOrderKey])),
    reorderableKeys: new Set(rows.map(shellKey)),
    allowReorder: true,
    supportsExpectedPosition: () => true,
    controller,
    canOperate,
    reorder: async (thread, orderKey) => {
      orderAttempts += 1;
      if (row(thread.id).pinnedAt != null) return false;
      if (orderAttempts === throwOrderAt) throw new Error("order transport failed");
      if (orderAttempts === failOrderAt) return false;
      orderWrites.push({ id: thread.id, orderKey });
      rows = rows.map((candidate) =>
        shellKey(candidate) === shellKey(thread)
          ? { ...candidate, activeOrderKey: orderKey }
          : candidate,
      );
      return true;
    },
    live: {
      state: () => state,
    },
    onAssignmentFailure: (cause) => assignmentFailures.push(cause),
    onPositionRejected: () => positionRejections.push(undefined),
    onPositionFailure: (assignmentSaved, cause) =>
      positionFailures.push({ assignmentSaved, cause }),
    ...overrides,
  });
  const groupOrder = (id: string | null) => {
    const grouped = groupPersonalThreads(state, activeRows());
    return (
      id === null
        ? grouped.ungrouped
        : grouped.groups.find((group) => group.workstream.id === id)!.threads
    ).map((thread) => thread.id);
  };
  return {
    row,
    input,
    groupOrder,
    assignmentWrites,
    orderWrites,
    assignmentFailures,
    positionFailures,
    positionRejections,
    denied,
    setAssignAllowed: (allowed: boolean) => (assignAllowed = allowed),
    rejectAssignment: () => (rejectAssignment = true),
    throwAssignment: (cause: Error) => (assignmentError = cause),
    failOrderAt: (count: number) => (failOrderAt = count),
    throwOrderAt: (count: number) => (throwOrderAt = count),
    revokeAfterWrites: (count: number) => (revokeAfterWrites = count),
    revokeAfterAssignment: () => (revokeAfterAssignment = true),
    setCreatedAt: (id: string, createdAt: string) => {
      rows = rows.map((thread) => (thread.id === id ? { ...thread, createdAt } : thread));
    },
    add: (id: string, orderKey: string, workstreamId: string) => {
      const added = {
        ...rows[0]!,
        id: ThreadId.make(id),
        activeOrderKey: orderKey,
      };
      rows = [...rows, added];
      assignments.set(personalThreadKey(added), {
        threadId: added.id,
        workstreamId,
        revision: 1,
        updatedAt: at,
      });
    },
    reassign: (id: string, workstreamId: string) => {
      assignments.set(personalThreadKey({ environmentId, id: ThreadId.make(id) }), {
        threadId: ThreadId.make(id),
        workstreamId,
        revision: 3,
        updatedAt: at,
      });
    },
    setOrderKey: (id: string, key: string) => {
      rows = rows.map((thread) => (thread.id === id ? { ...thread, activeOrderKey: key } : thread));
    },
    unpin: () => {
      rows = rows.map((thread) => (thread.id === movedId ? { ...thread, pinnedAt: null } : thread));
    },
  };
}

/** An individually snoozed member: still in the saved roster, absent from what the sidebar plans. */
function snooze(input: PersonalThreadPlacementInput, id: string): PersonalThreadPlacementInput {
  return {
    ...input,
    activeThreads: input.activeThreads.filter((thread) => thread.id !== id),
    orderRoster: input.orderRoster.filter((thread) => thread.id !== id),
  };
}

function snoozedAlpha(input: PersonalThreadPlacementInput, sleepers: readonly string[]) {
  return {
    ...input,
    state: { ...input.state, workstreams: input.state.workstreams.filter(({ id }) => id !== "a") },
    activeThreads: input.activeThreads.filter(({ id }) => !sleepers.includes(id)),
    orderRoster: input.orderRoster.filter(({ id }) => !sleepers.includes(id)),
  };
}

describe("placePersonalThread", () => {
  it.each(["same project", "filtered project", "pin shelf"])(
    "rejects a drop that would reverse stationary sleeping members (%s)",
    async (origin) => {
      const pinned = origin === "pin shelf";
      const f = fixture(
        ["other", "anchor", "tail", "moved"],
        [["anchor", "a"], ["tail", "a"], ...(pinned ? [] : ([["moved", "b"]] as const))],
        pinned ? "moved" : undefined,
      );
      f.setOrderKey("other", "m");
      f.setOrderKey("anchor", "m");
      f.setOrderKey("tail", "h");
      f.setOrderKey("moved", "t");
      if (origin === "filtered project") f.denied.add("tail");
      const input = snoozedAlpha(f.input(null, "other"), ["tail"]);
      let unpins = 0;
      const placed = await placePersonalThread({
        ...input,
        unpin: async () => {
          unpins += 1;
          f.unpin();
          return true;
        },
      });
      expect({
        placed,
        assignments: f.assignmentWrites,
        unpins,
        writes: f.orderWrites,
        saved: f.groupOrder("a"),
        notices: f.positionRejections.length,
        receiptFailures: f.positionFailures.length,
      }).toEqual({
        placed: false,
        assignments: [],
        unpins: 0,
        writes: [],
        saved: ["tail", "anchor"],
        notices: 1,
        receiptFailures: 0,
      });
    },
  );

  it("rejects the whole plan when only its second stationary write would invert a sleeping lane", async () => {
    const f = fixture(
      ["a1", "a2", "a3", "moved"],
      [
        ["a1", "a"],
        ["a2", "a"],
        ["a3", "a"],
      ],
    );
    f.setOrderKey("a1", "m");
    f.setOrderKey("a2", "m");
    f.setOrderKey("a3", "n");
    f.setOrderKey("moved", "t");
    f.failOrderAt(3);
    expect(await placePersonalThread(snoozedAlpha(f.input(null, "a1", true), ["a3"]))).toBe(false);
    expect({
      writes: f.orderWrites,
      saved: f.groupOrder("a"),
      failures: f.positionFailures,
    }).toEqual({
      writes: [],
      saved: ["a1", "a2", "a3"],
      failures: [],
    });
    expect(f.positionRejections).toHaveLength(1);
  });

  it.each([false, true])(
    "allows a harmless sleeping-lane rekey, including an RPC failure after it (%s)",
    async (failAfterFirst) => {
      const f = fixture(
        ["other", "tail", "anchor", "moved"],
        [
          ["tail", "a"],
          ["anchor", "a"],
        ],
      );
      f.setOrderKey("other", "m");
      f.setOrderKey("anchor", "m");
      f.setOrderKey("tail", "c");
      f.setOrderKey("moved", "t");
      if (failAfterFirst) f.failOrderAt(2);
      expect(await placePersonalThread(snoozedAlpha(f.input(null, "other"), ["tail"]))).toBe(
        !failAfterFirst,
      );
      expect(f.orderWrites[0]?.id).toBe("anchor");
      expect(f.groupOrder("a")).toEqual(["tail", "anchor"]);
      expect(f.positionRejections).toEqual([]);
      expect(f.positionFailures).toHaveLength(failAfterFirst ? 1 : 0);
    },
  );

  it("can rekey a single stationary sleeping member", async () => {
    const f = fixture(["other", "anchor", "moved"], [["anchor", "a"]]);
    f.setOrderKey("other", "m");
    f.setOrderKey("anchor", "m");
    f.setOrderKey("moved", "t");
    expect(await placePersonalThread(snoozedAlpha(f.input(null, "other"), []))).toBe(true);
    expect(f.orderWrites[0]?.id).toBe("anchor");
    expect(f.groupOrder("a")).toEqual(["anchor"]);
    expect(f.assignmentWrites).toEqual([]);
  });

  it("allows the woken mover to change its own saved position while retaining assignment", async () => {
    const f = fixture(
      ["moved", "tail", "other"],
      [
        ["moved", "a"],
        ["tail", "a"],
      ],
    );
    expect(await placePersonalThread(snoozedAlpha(f.input(null, "other", true), ["tail"]))).toBe(
      true,
    );
    expect(f.orderWrites.map(({ id }) => id)).toEqual(["moved"]);
    expect(f.groupOrder("a")).toEqual(["tail", "moved"]);
    expect(f.assignmentWrites).toEqual([]);
  });

  it("reorders an unsettled historical member in Unassigned without removing its saved Workstream", async () => {
    const f = fixture(["u1", "moved", "u2"], [["moved", "a"]]);
    const input = f.input(null, "u1");
    const state: PersonalWorkstreamsState = {
      ...input.state,
      workstreams: input.state.workstreams.map((workstream) =>
        workstream.id === "a" ? { ...workstream, lifecycle: "completed" } : workstream,
      ),
    };
    expect(await placePersonalThread({ ...input, state })).toBe(true);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites.length).toBeGreaterThan(0);
    expect(state.assignmentsByThreadKey.get(personalThreadKey(input.thread))?.workstreamId).toBe(
      "a",
    );
  });

  it.each([
    { after: false, neighbor: "u1", expected: ["moved", "u1", "u2"] },
    { after: true, neighbor: "u2", expected: ["u1", "u2", "moved"] },
  ])("persists supported internal Unassigned placement: $after", async (scenario) => {
    const f = fixture(["u1", "moved", "u2"], []);
    expect(await placePersonalThread(f.input(null, scenario.neighbor, scenario.after))).toBe(true);
    expect(f.groupOrder(null)).toEqual(scenario.expected);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites.length).toBeGreaterThan(0);
  });

  it.each([null, "0n"])(
    "saves a leading move past a pin's unused active key %s",
    async (pinKey) => {
      const f = fixture(
        ["first", "moved", "pinned"],
        [
          ["first", "a"],
          ["moved", "a"],
          ["pinned", "a"],
        ],
        "pinned",
      );
      if (pinKey !== null) f.setOrderKey("pinned", pinKey);
      const input = f.input("a", "first");
      const members = [...input.activeThreads, f.row("pinned")];
      expect(
        await placePersonalThread({
          ...input,
          activeThreads: members,
          reorderableKeys: new Set(members.map(shellKey)),
        }),
      ).toBe(true);
      expect(f.groupOrder("a")).toEqual(["moved", "first"]);
      expect(f.orderWrites.map(({ id }) => id)).toEqual(["first", "moved"]);
      expect(f.orderWrites.every(({ orderKey }) => /^[a-z]+$/.test(orderKey))).toBe(true);
      expect(f.row("pinned").activeOrderKey).toBe(pinKey);
    },
  );

  it.each([
    { after: false, expected: ["a1", "moved", "a2"] },
    { after: true, expected: ["a1", "a2", "moved"] },
  ])("places Unassigned into a workstream at the exact row target: $after", async (scenario) => {
    const f = fixture();
    const untouchedKey = f.row("b1").activeOrderKey;
    expect(await placePersonalThread(f.input("a", "a2", scenario.after))).toBe(true);
    expect(f.groupOrder("a")).toEqual(scenario.expected);
    expect(f.groupOrder(null)).toEqual(["u1", "u2"]);
    expect(f.groupOrder("b")).toEqual(["b1"]);
    expect(f.row("b1").activeOrderKey).toBe(untouchedKey);
    expect(f.orderWrites.every(({ id }) => ["a1", "a2", "moved"].includes(id))).toBe(true);
    expect(f.assignmentWrites).toEqual(["a"]);
  });

  it.each([
    { destinationId: "a", rejectSecond: false },
    { destinationId: "a", rejectSecond: true },
    { destinationId: null, rejectSecond: false },
    { destinationId: null, rejectSecond: true },
  ])(
    "preserves destination siblings when arriving between equal keys (lane=$destinationId, rejectSecond=$rejectSecond)",
    async ({ destinationId, rejectSecond }) => {
      const siblings = ["a1", "a2", "b1", "b2"];
      const ids = [...siblings, "moved", "control"];
      const f = fixture(ids, [
        ...(destinationId === null
          ? [["moved", "a"] as const]
          : siblings.map((id) => [id, destinationId] as const)),
        ["control", "b"],
      ]);
      f.setOrderKey("b1", "m");
      f.setOrderKey("b2", "m");
      f.setOrderKey("moved", "t");
      if (rejectSecond) f.failOrderAt(2);

      const input = f.input(destinationId, "b1", true);
      const siblingOrderAfterWrites: string[][] = [];
      expect(
        await placePersonalThread({
          ...input,
          reorder: async (thread, key) => {
            const saved = await input.reorder(thread, key);
            if (saved) {
              siblingOrderAfterWrites.push(
                f.groupOrder(destinationId).filter((id) => id !== "moved"),
              );
            }
            return saved;
          },
        }),
      ).toBe(!rejectSecond);

      expect(f.assignmentWrites).toEqual([destinationId]);
      expect(f.positionFailures.map(({ assignmentSaved }) => assignmentSaved)).toEqual(
        rejectSecond ? [true] : [],
      );
      expect(siblingOrderAfterWrites).toHaveLength(rejectSecond ? 1 : 5);
      for (const order of siblingOrderAfterWrites) expect(order).toEqual(siblings);
      expect(f.row("control").activeOrderKey).toBeNull();

      const reloadedRows = JSON.parse(
        JSON.stringify(ids.map(f.row).reverse()),
      ) as EnvironmentThreadShell[];
      const reloaded = groupPersonalThreads(input.state, sortActiveThreadsByOrderKey(reloadedRows));
      const lane =
        destinationId === null
          ? reloaded.ungrouped
          : reloaded.groups.find(({ workstream }) => workstream.id === destinationId)!.threads;
      expect(lane.map(({ id }) => id).filter((id) => id !== "moved")).toEqual(siblings);
      if (!rejectSecond) {
        expect(lane.map(({ id }) => id)).toEqual(["a1", "a2", "b1", "moved", "b2"]);
      }
    },
  );

  it.each(
    [
      { destinationId: null, endpoint: "tail", upper: "z", keyless: ["a"] },
      { destinationId: "a", endpoint: "fixed", upper: "z", keyless: ["a1", "a2"] },
      { destinationId: "a", endpoint: "fixed", upper: "n", keyless: ["a1", "a2"] },
    ].flatMap((scenario) => [false, true].map((rejectSecond) => ({ ...scenario, rejectSecond }))),
  )(
    "splits tied keys below a hidden read-only endpoint (lane=$destinationId, upper=$upper, rejectSecond=$rejectSecond)",
    async ({ destinationId, endpoint, upper, keyless, rejectSecond }) => {
      const siblings = [...keyless, "b1", "b2", endpoint];
      const ids = [...keyless, "b1", "b2", "u", endpoint];
      const f = fixture(
        ids,
        destinationId === null ? [] : siblings.map((id) => [id, destinationId]),
        undefined,
        "u",
      );
      f.setOrderKey("b1", "m");
      f.setOrderKey("b2", "m");
      f.setOrderKey("u", "t");
      f.setOrderKey(endpoint, upper);
      f.denied.add(endpoint);
      if (rejectSecond) f.failOrderAt(2);

      const input = f.input(destinationId, "b1", true);
      const siblingOrders: string[][] = [];
      expect(
        await placePersonalThread({
          ...input,
          activeThreads: input.activeThreads.filter(({ id }) => id !== endpoint),
          reorder: async (thread, key) => {
            const saved = await input.reorder(thread, key);
            if (saved) siblingOrders.push(f.groupOrder(destinationId).filter((id) => id !== "u"));
            return saved;
          },
        }),
      ).toBe(!rejectSecond);

      expect(f.assignmentWrites).toEqual(destinationId === null ? [] : [destinationId]);
      expect(f.positionFailures.map(({ assignmentSaved }) => assignmentSaved)).toEqual(
        rejectSecond ? [destinationId !== null] : [],
      );
      expect(f.orderWrites.map(({ id }) => id)).toEqual(rejectSecond ? ["b2"] : ["b2", "u"]);
      for (const order of siblingOrders) expect(order).toEqual(siblings);
      for (const id of keyless) expect(f.row(id).activeOrderKey).toBeNull();
      expect(f.row("b1").activeOrderKey).toBe("m");
      expect(f.row(endpoint).activeOrderKey).toBe(upper);

      const savedRows = structuredClone(ids.toReversed().map(f.row));
      const reloaded = groupPersonalThreads(
        structuredClone(input.state),
        sortActiveThreadsByOrderKey(savedRows),
      );
      const lane =
        destinationId === null
          ? reloaded.ungrouped
          : reloaded.groups.find(({ workstream }) => workstream.id === destinationId)!.threads;
      const reloadedIds = lane.map(({ id }) => id);
      expect(reloadedIds.filter((id) => id !== "u")).toEqual(siblings);
      if (!rejectSecond) expect(reloadedIds).toEqual([...keyless, "b1", "u", "b2", endpoint]);
    },
  );

  it("rejects a tie between equal fixed bounds before saving membership, unpinning, or writing keys", async () => {
    const f = fixture(
      ["b0", "b1", "b2", "u"],
      [
        ["b0", "a"],
        ["b1", "a"],
        ["b2", "a"],
      ],
      "u",
      "u",
    );
    for (const id of ["b0", "b1", "b2"]) f.setOrderKey(id, "m");
    f.setOrderKey("u", "t");
    f.denied.add("b0");
    f.denied.add("b2");
    let unpins = 0;
    expect(
      await placePersonalThread(
        f.input("a", "b1", true, {
          unpin: async () => {
            unpins += 1;
            return true;
          },
        }),
      ),
    ).toBe(false);
    expect(f.assignmentWrites).toEqual([]);
    expect(unpins).toBe(0);
    expect(f.orderWrites).toEqual([]);
    expect(f.groupOrder("a")).toEqual(["b0", "b1", "b2"]);
    expect(f.row("u").pinnedAt).toBe(at);
    expect(f.positionRejections).toHaveLength(1);
  });

  it.each([
    { ids: ["anchor", "moving", "tail"], fixed: ["tail"], key: null },
    {
      ids: ["a-fixed", "anchor", "moving", "z-fixed"],
      fixed: ["a-fixed", "z-fixed"],
      key: "m",
    },
  ])(
    "assigns and unpins into the natural slot with retained key $key",
    async ({ ids, fixed, key }) => {
      const f = fixture(
        ids,
        ids.filter((id) => id !== "moving").map((id) => [id, "a"]),
        "moving",
        "moving",
      );
      if (key !== null) for (const id of ids) f.setOrderKey(id, key);
      for (const id of fixed) f.denied.add(id);
      const input = f.input("a", "anchor", true);
      expect(
        await placePersonalThread({
          ...input,
          activeThreads: input.activeThreads.filter(({ id }) => !f.denied.has(id)),
          unpin: async () => {
            expect(f.assignmentWrites).toEqual(["a"]);
            expect(f.orderWrites).toEqual([]);
            f.unpin();
            return true;
          },
        }),
      ).toBe(true);
      expect(f.row("moving").pinnedAt).toBeNull();
      expect(f.groupOrder("a")).toEqual(ids);
      expect(f.orderWrites).toEqual([]);
    },
  );

  it("materializes only the keyless tail after a grouped arrival in Unassigned", async () => {
    const f = fixture(
      ["u1", "a1", "b1", "moved", "a2", "u2", "u3"],
      [
        ["moved", "a"],
        ["a1", "a"],
        ["a2", "a"],
        ["b1", "b"],
      ],
    );
    f.setOrderKey("u3", "m");
    f.setOrderKey("moved", "t");
    expect(await placePersonalThread(f.input(null, "u1", true))).toBe(true);
    expect(f.groupOrder(null)).toEqual(["u1", "moved", "u2", "u3"]);
    expect(f.groupOrder("a")).toEqual(["a1", "a2"]);
    expect([f.row("a1").activeOrderKey, f.row("a2").activeOrderKey]).toEqual([null, null]);
    expect(f.row("u3").activeOrderKey).toBe("m");
    expect(f.row("u1").activeOrderKey).toBeNull();
    expect(f.orderWrites.map(({ id }) => id)).toEqual(["u2", "moved"]);
    expect(f.orderWrites.every(({ orderKey }) => /^[a-z]+$/.test(orderKey))).toBe(true);
    expect(f.assignmentWrites).toEqual([null]);
  });

  it("admits a pinned arrival to active ordering only after unpinning it", async () => {
    const f = fixture(undefined, undefined, "moved");
    f.setOrderKey("moved", "t");
    expect(
      await placePersonalThread(
        f.input("a", "a1", true, {
          unpin: async () => {
            expect(f.assignmentWrites).toEqual(["a"]);
            expect(f.orderWrites).toEqual([]);
            f.unpin();
            return true;
          },
        }),
      ),
    ).toBe(true);
    expect(f.row("moved").pinnedAt).toBeNull();
    expect(f.row("moved").activeOrderKey).not.toBeNull();
    expect(f.groupOrder("a")).toEqual(["a1", "moved", "a2"]);
    expect(f.groupOrder(null)).toEqual(["u1", "u2"]);
  });

  it.each(["source capability", "unpin callback"])(
    "rejects a pinned ordinal before any changes when missing %s",
    async (missing) => {
      const f = fixture(undefined, undefined, "moved");
      const input = f.input("a", "a1", true);
      const unpin = async () => {
        throw new Error("An invalid placement must leave the thread pinned");
      };
      const reorderableKeys = new Set(input.reorderableKeys);
      if (missing === "source capability") reorderableKeys.delete(shellKey(input.thread));
      expect(
        await placePersonalThread({
          ...input,
          reorderableKeys,
          unpin: missing === "unpin callback" ? undefined : unpin,
        }),
      ).toBe(false);
      expect(f.assignmentWrites).toEqual([]);
      expect(f.orderWrites).toEqual([]);
      expect(f.row("moved").pinnedAt).toBe(at);
      expect(f.positionRejections).toEqual([]);
    },
  );

  it.each([false, true])(
    "positions a pinned arrival at a keyed group's edge: after=%s",
    async (after) => {
      const f = fixture(
        undefined,
        [
          ["a1", "a"],
          ["a2", "a"],
          ["moved", "a"],
        ],
        "moved",
      );
      f.setOrderKey("a1", "a0");
      f.setOrderKey("a2", "a1");
      f.setOrderKey("moved", "a0m");
      expect(
        await placePersonalThread(
          f.input("a", after ? "a2" : "a1", after, {
            unpin: async () => {
              f.unpin();
              return true;
            },
          }),
        ),
      ).toBe(true);
      expect(f.assignmentWrites).toEqual([]);
      expect(f.orderWrites.some((write) => write.id === "moved")).toBe(true);
      expect(f.groupOrder("a")).toEqual(after ? ["a1", "a2", "moved"] : ["moved", "a1", "a2"]);
    },
  );

  it.each([true, false])(
    "uses natural group-drop order with allowReorder=%s",
    async (allowReorder) => {
      const f = fixture(["moved", "a1", "a2"]);
      expect(await placePersonalThread(f.input("a", null, false, { allowReorder }))).toBe(true);
      expect(f.groupOrder("a")).toEqual(["moved", "a1", "a2"]);
      expect(f.orderWrites).toEqual([]);
    },
  );

  it.each([false, true])(
    "keeps a pinned group-header drop assignment-only for order keys (external=%s)",
    async (external) => {
      const f = fixture(undefined, undefined, "moved");
      const input = f.input("a", null, false, {
        allowReorder: false,
        unpin: external
          ? async () => {
              expect(f.assignmentWrites).toEqual(["a"]);
              f.unpin();
              return true;
            }
          : undefined,
      });
      expect(await placePersonalThread(input)).toBe(true);
      expect(f.assignmentWrites).toEqual(["a"]);
      expect(f.orderWrites).toEqual([]);
      expect(f.row("moved").pinnedAt).toBe(external ? null : at);
    },
  );

  it("treats a same-group header drop as a no-op even when assignment and order are unavailable", async () => {
    const f = fixture(undefined, [
      ["moved", "a"],
      ["a1", "a"],
      ["a2", "a"],
    ]);
    f.setAssignAllowed(false);
    expect(await placePersonalThread(f.input("a", null, false, { allowReorder: false }))).toBe(
      true,
    );
    expect(f.groupOrder("a")).toEqual(["a1", "moved", "a2"]);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites).toEqual([]);
  });

  it("keeps the thread pinned when a header drop's assignment reply trails a move to another lane", async () => {
    const f = fixture(undefined, undefined, "moved");
    const unpin = vi.fn(async () => {
      f.unpin();
      return true;
    });
    const input = f.input("a", null, false, { unpin });
    const reply = Promise.withResolvers<void>();
    const placement = placePersonalThread({
      ...input,
      controller: {
        ...input.controller,
        assign: async (thread, workstreamId) => {
          const result = await input.controller.assign(thread, workstreamId);
          await reply.promise;
          return result;
        },
      },
    });
    expect(f.assignmentWrites).toEqual(["a"]);
    f.reassign("moved", "b");
    reply.resolve();

    expect(await placement).toBe(false);
    expect(unpin).not.toHaveBeenCalled();
    expect(f.row("moved").pinnedAt).toBe(at);
    expect(
      input.live.state().assignmentsByThreadKey.get(personalThreadKey(input.thread)),
    ).toMatchObject({ workstreamId: "b" });
    expect(f.positionFailures).toEqual([
      {
        assignmentSaved: true,
        cause: expect.objectContaining({ message: expect.stringContaining("changed elsewhere") }),
      },
    ]);
  });

  it("assigns into an empty group without writing an order key", async () => {
    const f = fixture();
    expect(await placePersonalThread(f.input("empty", null))).toBe(true);
    expect(f.groupOrder("empty")).toEqual(["moved"]);
    expect(f.orderWrites).toEqual([]);
  });

  it.each([
    "permission",
    "assignment",
    "destination",
    "neighbor-group",
    "neighbor-stale",
    "reorder-disabled",
    "moved-frozen",
    "neighbor-frozen",
  ])("rejects %s before changing membership or order", async (kind) => {
    const f = fixture();
    let input = f.input("a", "a1");
    if (kind === "permission") f.denied.add("moved");
    if (kind === "assignment") f.setAssignAllowed(false);
    if (kind === "destination") input = { ...input, destinationId: "deleted" };
    if (kind === "neighbor-group") input = { ...input, neighbor: f.row("b1") };
    if (kind === "neighbor-stale")
      input = {
        ...input,
        activeThreads: input.activeThreads.filter((thread) => thread.id !== "a1"),
      };
    if (kind === "reorder-disabled") input = { ...input, allowReorder: false };
    if (kind === "moved-frozen" || kind === "neighbor-frozen") {
      const keys = new Set(input.reorderableKeys);
      keys.delete(shellKey(f.row(kind === "moved-frozen" ? "moved" : "a1")));
      input = { ...input, reorderableKeys: keys };
    }
    expect(await placePersonalThread(input)).toBe(false);
    expect(f.groupOrder("a")).toEqual(["a1", "a2"]);
    expect(f.groupOrder(null)).toEqual(["u1", "moved", "u2"]);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites).toEqual([]);
    expect(f.positionRejections).toEqual([]);
  });

  it("rejects a leading move that would need to materialize a read-only keyless row", async () => {
    const f = fixture(
      ["a1", "frozen", "moved", "a2"],
      [
        ["a1", "a"],
        ["frozen", "a"],
        ["a2", "a"],
      ],
    );
    const input = f.input("a", "a1");
    const writable = new Set(input.reorderableKeys);
    writable.delete(shellKey(f.row("frozen")));
    expect(await placePersonalThread({ ...input, reorderableKeys: writable })).toBe(false);
    expect(f.groupOrder("a")).toEqual(["a1", "frozen", "a2"]);
    expect(f.groupOrder(null)).toEqual(["moved"]);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites).toEqual([]);
    expect(f.positionRejections).toHaveLength(1);
  });

  describe("hidden siblings keyed by their sort key", () => {
    const lane = (ids: readonly string[]) => ids.map((id) => [id, "a"] as const);
    const hide = (
      input: PersonalThreadPlacementInput,
      id: string,
      readOnly: boolean,
    ): PersonalThreadPlacementInput => {
      const reorderableKeys = new Set(input.reorderableKeys);
      if (readOnly)
        reorderableKeys.delete(shellKey(input.orderRoster.find((row) => row.id === id)!));
      return {
        ...input,
        activeThreads: input.activeThreads.filter((thread) => thread.id !== id),
        reorderableKeys,
      };
    };

    it.each([true, false])(
      "distinguishes leading-slot refusals and a successful retry without exposing rows (DEV=%s)",
      async (dev) => {
        const f = fixture(["a1", "a2", "a3", "u1"], lane(["a1", "a2", "a3"]), undefined, "u1");
        f.setOrderKey("a3", "m");
        f.setOrderKey("u1", "t");
        const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
        try {
          vi.stubEnv("MODE", "development");
          vi.stubEnv("DEV", dev);
          const first = f.input("a", "a1");
          expect(await placePersonalThread(hide(first, "a2", true))).toBe(false);
          expect(await placePersonalThread(snooze(first, "a2"))).toBe(false);
          expect(
            await placePersonalThread({ ...first, supportsExpectedPosition: () => false }),
          ).toBe(false);
          expect(f.positionRejections).toHaveLength(3);
          expect(f.assignmentWrites).toEqual([]);
          expect(f.orderWrites).toEqual([]);

          expect(await placePersonalThread(f.input("a", "a2", true))).toBe(true);
          expect(f.orderWrites).toEqual([{ id: "u1", orderKey: "g" }]);
          expect(f.groupOrder("a")).toEqual(["a1", "a2", "u1", "a3"]);
          const reasons = dev
            ? ["unwritable-sibling", "unsafe-order", "guard-unavailable", null]
            : [];
          expect(debug.mock.calls).toEqual(
            reasons.map((cancelReason) => [
              "[workstream thread drop plan]",
              { plannerBranch: "leading-slot", cancelReason },
            ]),
          );
        } finally {
          debug.mockRestore();
          vi.unstubAllEnvs();
        }
      },
    );

    it("places beside a hidden read-only arranged sibling with one write", async () => {
      const f = fixture(["h", "b", "c", "d"], lane(["h", "b", "c", "d"]), undefined, "h");
      f.setOrderKey("c", "m");
      f.setOrderKey("d", "t");
      expect(await placePersonalThread(hide(f.input("a", "b", true), "c", true))).toBe(true);
      expect(f.positionRejections).toEqual([]);
      expect(f.orderWrites).toEqual([{ id: "h", orderKey: expect.stringMatching(/^[a-z]+$/) }]);
      expect(f.groupOrder("a")).toEqual(["b", "h", "c", "d"]);
      expect(f.row("c").activeOrderKey).toBe("m");
    });

    it("keeps a hidden keyless sibling above a drop at the visible top", async () => {
      const f = fixture(["h", "b", "c"], lane(["h", "b", "c"]), undefined, "c");
      expect(await placePersonalThread(hide(f.input("a", "b"), "h", true))).toBe(true);
      expect(f.orderWrites.map(({ id }) => id)).toEqual(["b", "c"]);
      expect(f.row("h").activeOrderKey).toBeNull();
      expect(f.groupOrder("a")).toEqual(["h", "c", "b"]);
    });

    it("materializes the affected keyless tail, including a status-hidden writable sibling", async () => {
      const f = fixture(["h", "b", "c", "d"], lane(["h", "b", "c", "d"]), undefined, "h");
      expect(await placePersonalThread(hide(f.input("a", "b", true), "c", false))).toBe(true);
      expect(f.orderWrites.map(({ id }) => id)).toEqual(["d", "c", "h"]);
      expect(f.orderWrites.every(({ orderKey }) => /^[a-z]+$/.test(orderKey))).toBe(true);
      expect(f.row("b").activeOrderKey).toBeNull();
      expect(f.groupOrder("a")).toEqual(["b", "h", "c", "d"]);
    });

    it("plans members by sort key whatever the caller's key map holds", async () => {
      const run = async (sidebarStyle: boolean) => {
        const f = fixture(["h", "b", "c", "d"], lane(["h", "b", "c", "d"]), undefined, "h");
        f.setOrderKey("c", "m");
        f.setOrderKey("d", "t");
        const input = hide(f.input("a", "b", true), "c", true);
        // Sidebar.tsx gives implied keys to visible active rows only and raw keys to the rest.
        const activeKeysById = sidebarStyle
          ? new Map([
              ...input.activeKeysById,
              ...input.activeThreads.map(
                (thread) => [shellKey(thread), activeThreadSortKey(thread)] as const,
              ),
            ])
          : input.activeKeysById;
        expect(await placePersonalThread({ ...input, activeKeysById })).toBe(true);
        return f.orderWrites;
      };
      const raw = await run(false);
      expect(raw).toHaveLength(1);
      expect(await run(true)).toEqual(raw);
    });

    it("rejects a tied-key rewrite that would move a lane member past an individually snoozed sibling", async () => {
      const f = fixture(["a1", "a2", "a3", "u1"], lane(["a1", "a2", "a3"]), undefined, "u1");
      f.setOrderKey("a1", "m");
      f.setOrderKey("a2", "m");
      f.setOrderKey("a3", "n");
      f.setOrderKey("u1", "t");
      expect(await placePersonalThread(snooze(f.input("a", "a1", true), "a3"))).toBe(false);
      expect({
        assignments: f.assignmentWrites,
        writes: f.orderWrites,
        lane: f.groupOrder("a"),
        notices: f.positionRejections.length,
      }).toEqual({ assignments: [], writes: [], lane: ["a1", "a2", "a3"], notices: 1 });
    });
  });

  it("does not write order keys after an assignment failure", async () => {
    const f = fixture();
    f.rejectAssignment();
    expect(await placePersonalThread(f.input("a", "a1"))).toBe(false);
    expect(f.groupOrder("a")).toEqual(["a1", "a2"]);
    expect(f.groupOrder(null)).toEqual(["u1", "moved", "u2"]);
    expect(f.orderWrites).toEqual([]);
    expect(f.assignmentFailures).toEqual([failure]);
    expect(f.positionFailures).toEqual([]);
  });

  it("propagates an unexpected assignment exception without claiming its outcome", async () => {
    const f = fixture();
    const cause = new Error("assignment transport failed");
    f.throwAssignment(cause);
    await expect(placePersonalThread(f.input("a", "a1"))).rejects.toBe(cause);
    expect(f.orderWrites).toEqual([]);
    expect(f.assignmentFailures).toEqual([]);
    expect(f.positionFailures).toEqual([]);
  });

  it.each(["false", "throw", "permission"])(
    "reports saved membership after partial order failure: %s",
    async (kind) => {
      const f = fixture(
        ["u1", "a1", "b1", "moved", "a2", "hidden", "u2"],
        [
          ["a1", "a"],
          ["a2", "a"],
          ["hidden", "a"],
          ["b1", "b"],
        ],
      );
      f.setOrderKey("a1", "g");
      f.setOrderKey("a2", "g");
      f.setOrderKey("hidden", "m");
      f.setOrderKey("moved", "t");
      f.denied.add("hidden");
      if (kind === "false") f.failOrderAt(2);
      if (kind === "throw") f.throwOrderAt(2);
      if (kind === "permission") f.revokeAfterWrites(1);
      const input = f.input("a", "a1", true);
      expect(
        await placePersonalThread({
          ...input,
          activeThreads: input.activeThreads.filter(({ id }) => id !== "hidden"),
        }),
      ).toBe(false);
      expect(f.assignmentWrites).toEqual(["a"]);
      expect(f.orderWrites).toHaveLength(1);
      expect(f.orderWrites[0]!.id).toBe("a2");
      expect(f.groupOrder("a")).toEqual(["a1", "a2", "hidden", "moved"]);
      expect(f.row("hidden").activeOrderKey).toBe("m");
      expect(f.groupOrder(null)).toEqual(["u1", "u2"]);
      expect(f.positionFailures).toHaveLength(1);
      expect(f.positionFailures[0]!.assignmentSaved).toBe(true);
      expect(f.positionFailures[0]!.cause).toBeInstanceOf(Error);
    },
  );

  it("rechecks operation permission after assignment and before the first order write", async () => {
    const f = fixture();
    f.revokeAfterAssignment();
    expect(await placePersonalThread(f.input("a", "a1"))).toBe(false);
    expect(f.assignmentWrites).toEqual(["a"]);
    expect(f.groupOrder("a")).toEqual(["a1", "moved", "a2"]);
    expect(f.orderWrites).toEqual([]);
    expect(f.positionFailures[0]!.assignmentSaved).toBe(true);
  });

  it("does not claim a saved assignment for a same-group order failure", async () => {
    const f = fixture(undefined, [
      ["moved", "a"],
      ["a1", "a"],
      ["a2", "a"],
    ]);
    f.failOrderAt(1);
    expect(await placePersonalThread(f.input("a", "a1"))).toBe(false);
    expect(f.groupOrder("a")).toEqual(["a1", "moved", "a2"]);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.positionFailures[0]!.assignmentSaved).toBe(false);
  });
});

describe("reorderPersonalGroupPin", () => {
  it.each(["rejected", "destination changed"] as const)(
    "leaves the saved pin keys alone when a cross-group assignment is %s",
    async (outcome) => {
      const thread = { ...fixture(["moving"]).row("moving"), pinnedAt: at, pinOrderKey: "t" };
      const neighbor = { ...thread, id: ThreadId.make("neighbor"), pinOrderKey: "m" };
      let destination = [neighbor];
      const assign = vi.fn(async () => {
        if (outcome === "rejected") return false;
        destination = [thread, { ...neighbor, pinOrderKey: "c" }];
        return true;
      });
      const reorder = vi.fn(async () => true);
      const onPositionFailure = vi.fn();
      expect(
        await reorderPersonalGroupPin({
          thread,
          destinationId: "b",
          neighbor,
          after: false,
          assign,
          readPinnedInGroup: () => destination,
          canReorder: () => true,
          reorder,
          onWaiting: vi.fn(),
          onPositionFailure,
        }),
      ).toBe(false);
      expect(assign).toHaveBeenCalledExactlyOnceWith(thread, "b");
      expect(reorder).not.toHaveBeenCalled();
      if (outcome === "rejected") expect(onPositionFailure).not.toHaveBeenCalled();
      else expect(onPositionFailure).toHaveBeenCalledExactlyOnceWith(true, expect.any(Error));
    },
  );

  const pinFixture = (keys: ReadonlyArray<string | null>) => {
    const moving = fixture(["moving"]).row("moving");
    let pins = keys.map((pinOrderKey, index) => ({
      ...moving,
      id: ThreadId.make(`pin-${index}`),
      // Pins with no key list newest first, in the order given here.
      createdAt: new Date(Date.UTC(2026, 0, 20 - index)).toISOString(),
      pinnedAt: at as EnvironmentThreadShell["pinnedAt"],
      pinOrderKey,
    }));
    const writes: string[] = [];
    const order = () => sortPinnedThreadsByOrderKey(pins).map(({ id }) => id as string);
    const onPositionFailure = vi.fn();
    const input = {
      thread: moving,
      destinationId: "b",
      neighbor: pins.at(-1)!,
      after: false,
      assign: vi.fn(async () => {
        writes.push("assign");
        return true;
      }),
      readPinnedInGroup: () => pins,
      canReorder: () => true,
      reorder: async (thread: EnvironmentThreadShell, orderKey: string) => {
        writes.push(`reorder ${thread.id}`);
        pins = pins.map((pin) => (pin.id === thread.id ? { ...pin, pinOrderKey: orderKey } : pin));
        return true;
      },
      pin: vi.fn(async (thread: EnvironmentThreadShell, pinOrderKey: string) => {
        writes.push("pin");
        pins = [...pins, { ...pins[0]!, id: thread.id, pinOrderKey }];
        return true;
      }),
      onWaiting: vi.fn(),
      onPositionFailure,
    };
    return { input, order, writes, onPositionFailure };
  };

  it.each([
    { name: "between keyed pins", keys: ["c", "m"], at: 1, siblings: 0 },
    { name: "above the first pin", keys: ["c", "m"], at: 0, siblings: 0 },
    { name: "between keyless pins", keys: [null, null], at: 1, siblings: 2 },
  ])("pins an unpinned thread $name as its last write", async ({ keys, at: slot, siblings }) => {
    const { input, order, writes, onPositionFailure } = pinFixture(keys);
    const neighbor = input.readPinnedInGroup()[slot]!;
    expect(await reorderPersonalGroupPin({ ...input, neighbor })).toBe(true);
    expect(order()).toEqual(["pin-0", "pin-1"].toSpliced(slot, 0, "moving"));
    expect(writes[0]).toBe("assign");
    expect(writes.at(-1)).toBe("pin");
    expect(writes).toHaveLength(siblings + 2);
    expect(input.assign).toHaveBeenCalledExactlyOnceWith(input.thread, "b");
    expect(onPositionFailure).not.toHaveBeenCalled();
  });

  it("reports a refused pin after the saved assignment, and never pins without a pin write", async () => {
    const refused = pinFixture(["c", "m"]);
    refused.input.pin.mockResolvedValue(false);
    expect(await reorderPersonalGroupPin(refused.input)).toBe(false);
    expect(refused.onPositionFailure).toHaveBeenCalledExactlyOnceWith(true, expect.any(Error));

    const { input, writes } = pinFixture(["c", "m"]);
    expect(await reorderPersonalGroupPin({ ...input, pin: undefined })).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe("placement replay across every lane and write order", () => {
  type Fixture = ReturnType<typeof fixture>;
  const inLane = (ids: readonly string[], workstreamId: string) =>
    ids.map((id) => [id, workstreamId] as const);
  const keys = (f: Fixture, byId: Record<string, string>) => {
    for (const [id, key] of Object.entries(byId)) f.setOrderKey(id, key);
  };
  const rejected = (f: Fixture) => ({
    assignments: f.assignmentWrites,
    writes: f.orderWrites,
    notices: f.positionRejections.length,
    failures: f.positionFailures.length,
  });
  const nothingWritten = { assignments: [], writes: [], notices: 1, failures: 0 };
  const recordingLane = (f: Fixture, input: PersonalThreadPlacementInput, id: string | null) => {
    const steps: string[][] = [];
    return {
      steps,
      input: {
        ...input,
        reorder: async (thread: EnvironmentThreadShell, key: string) => {
          const saved = await input.reorder(thread, key);
          if (saved) steps.push(f.groupOrder(id));
          return saved;
        },
      },
    };
  };

  // S1 is the snoozed-sibling case in "hidden siblings keyed by their sort key".
  it("S4 rejects a prefix-key rewrite that would pass a snoozed member", async () => {
    const f = fixture(["a1", "a2", "a3", "u1"], inLane(["a1", "a2", "a3"], "a"), undefined, "u1");
    keys(f, { a1: "b", a2: "bZ", a3: "n", u1: "t" });
    expect(await placePersonalThread(snooze(f.input("a", "a1", true), "a3"))).toBe(false);
    expect(rejected(f)).toEqual(nothingWritten);
    expect(f.groupOrder("a")).toEqual(["a1", "a2", "a3"]);
  });

  it("S2 rejects a rewrite that would pass a snoozed member of Unassigned", async () => {
    const f = fixture(["u1", "u2", "u3", "b1"], [["b1", "b"]], undefined, "b1");
    keys(f, { u1: "m", u2: "m", u3: "n", b1: "t" });
    expect(await placePersonalThread(snooze(f.input(null, "u1", true), "u3"))).toBe(false);
    expect(rejected(f)).toEqual(nothingWritten);
    expect(f.groupOrder(null)).toEqual(["u1", "u2", "u3"]);
  });

  it("S3 rejects a rewrite of keyless members that would pass a snoozed member", async () => {
    const f = fixture(
      ["a0", "a1", "a2", "a3", "b1"],
      [...inLane(["a0", "a1", "a2", "a3"], "a"), ["b1", "b"]],
      undefined,
      "b1",
    );
    f.setCreatedAt("a2", f.row("a1").createdAt);
    expect(await placePersonalThread(snooze(f.input("a", "a1", true), "a3"))).toBe(false);
    expect(rejected(f)).toEqual(nothingWritten);
    expect(f.groupOrder("a")).toEqual(["a0", "a1", "a2", "a3"]);
  });

  it("S7 rejects a rewrite that would pass a pinned member of the lane", async () => {
    const f = fixture(["a1", "a2", "a3", "u1"], inLane(["a1", "a2", "a3"], "a"), "a3", "u1");
    keys(f, { a1: "m", a2: "m", a3: "n", u1: "t" });
    expect(await placePersonalThread(f.input("a", "a1", true))).toBe(false);
    expect(rejected(f)).toEqual(nothingWritten);
    expect(f.groupOrder("a")).toEqual(["a1", "a2"]);
  });

  it("S5ok places beside a snoozed member with one write when nothing is passed", async () => {
    const f = fixture(["a1", "a2", "a3", "u1"], inLane(["a1", "a2", "a3"], "a"), undefined, "u1");
    keys(f, { a1: "m", a2: "q", a3: "c", u1: "t" });
    expect(await placePersonalThread(snooze(f.input("a", "a1", true), "a3"))).toBe(true);
    expect({
      assignments: f.assignmentWrites,
      writes: f.orderWrites,
      lane: f.groupOrder("a"),
      notices: f.positionRejections.length,
    }).toEqual({
      assignments: ["a"],
      writes: [{ id: "u1", orderKey: "o" }],
      lane: ["a3", "a1", "u1", "a2"],
      notices: 0,
    });
  });

  it("reorders the planned writes so every partial save keeps the old or the new order (ccc)", async () => {
    const f = fixture(["r0", "r1", "r2"], inLane(["r0", "r1", "r2"], "a"), undefined, "r2");
    keys(f, { r0: "c", r1: "c", r2: "c" });
    const run = recordingLane(f, f.input("a", "r0", true), "a");
    expect(await placePersonalThread(run.input)).toBe(true);
    expect(f.orderWrites).toEqual([
      { id: "r1", orderKey: "tn" },
      { id: "r2", orderKey: "nb" },
      { id: "r0", orderKey: "gn" },
    ]);
    for (const step of run.steps)
      expect([
        ["r0", "r1", "r2"],
        ["r0", "r2", "r1"],
      ]).toContainEqual(step);
  });

  it("rejects a move with no prefix-safe write order (cccc)", async () => {
    const ids = ["r0", "r1", "r2", "r3"];
    const f = fixture(ids, inLane(ids, "a"), undefined, "r3");
    keys(f, { r0: "c", r1: "c", r2: "c", r3: "c" });
    expect(await placePersonalThread(f.input("a", "r0", true))).toBe(false);
    expect(rejected(f)).toEqual(nothingWritten);
    expect(f.groupOrder("a")).toEqual(ids);
  });

  it("keeps every prefix, the final order and the slot in exhaustive 3 and 4 row lanes", async () => {
    const alphabet = ["c", "m", "n", "t"];
    const counts = { placed: 0, rejected: 0, broken: 0 };
    for (const size of [3, 4]) {
      const ids = Array.from({ length: size }, (_, index) => `r${index}`);
      for (let combo = 0; combo < alphabet.length ** size; combo += 1) {
        const keyOf = (index: number) =>
          alphabet[Math.floor(combo / alphabet.length ** index) % 4]!;
        const start = sortActiveThreadsByOrderKey(
          ids.map((id, index) => ({ id, createdAt: at, activeOrderKey: keyOf(index) })),
        ).map(({ id }) => id);
        for (const movedId of ids) {
          for (const neighborId of ids) {
            if (neighborId === movedId) continue;
            for (const after of [false, true]) {
              const gap = start.indexOf(neighborId) - start.indexOf(movedId);
              if (gap === (after ? -1 : 1)) continue;
              const f = fixture(ids, inLane(ids, "a"), undefined, movedId);
              ids.forEach((id, index) => f.setOrderKey(id, keyOf(index)));
              const run = recordingLane(f, f.input("a", neighborId, after), "a");
              const placed = await placePersonalThread(run.input);
              const final: readonly string[] = f.groupOrder("a");
              const stationary = (order: readonly string[]) => order.filter((id) => id !== movedId);
              const slot = final.indexOf(movedId);
              const ok = placed
                ? f.positionRejections.length === 0 &&
                  stationary(final).join() === stationary(start).join() &&
                  final[slot + (after ? -1 : 1)] === neighborId &&
                  run.steps.every(
                    (step) => step.join() === start.join() || step.join() === final.join(),
                  )
                : f.orderWrites.length === 0 && f.positionRejections.length === 1;
              if (!ok) counts.broken += 1;
              else if (placed) counts.placed += 1;
              else counts.rejected += 1;
            }
          }
        }
      }
    }
    expect(counts).toEqual({ placed: 4_932, rejected: 188, broken: 0 });
  });

  it("holds the replay invariant across seeded lanes with hidden, pinned and tied rows", async () => {
    const pool = ["c", "m", "m", "m", "n", "t", null, null, "bZ", "0n"] as const;
    const counts = { cases: 0, placed: 0, rejected: 0, multiWrite: 0, broken: 0 };
    for (let seed = 1; seed <= 500; seed += 1) {
      // mulberry32
      let state = seed;
      const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
      const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
      const size = 3 + Math.floor(random() * 5);
      const ids = Array.from({ length: size }, (_, index) => `r${index}`);
      const laneOf = new Map(ids.map((id) => [id, pick(["a", "b", null] as const)]));
      const pinnedId = random() < 0.3 ? pick(ids) : undefined;
      const snoozed = new Set(ids.filter((id) => id !== pinnedId && random() < 0.2));
      const visible = ids.filter((id) => id !== pinnedId && !snoozed.has(id));
      if (visible.length < 2) continue;
      const movedId = pick(visible);
      const neighborId = pick(visible.filter((id) => id !== movedId));
      const destinationId = laneOf.get(neighborId)!;
      const after = random() < 0.5;
      const f = fixture(
        ids,
        ids.flatMap((id) => (laneOf.get(id) ? [[id, laneOf.get(id)!] as const] : [])),
        pinnedId,
        movedId,
      );
      for (const id of ids) {
        const key = pick(pool);
        if (key !== null) f.setOrderKey(id, key);
        if (random() < 0.5) f.setCreatedAt(id, at);
      }
      let input = f.input(destinationId, neighborId, after);
      for (const id of snoozed) input = snooze(input, id);

      // Include hidden rows and plain saved pin keys when checking restoration order.
      const laneFor = (row: EnvironmentThreadShell) =>
        input.state.assignmentsByThreadKey.get(personalThreadKey(row))?.workstreamId ?? null;
      const lanes = (): Map<string | null, string[]> =>
        new Map(
          [...new Set(laneOf.values())].map((lane) => {
            const members = ids.map(f.row).filter((row) => laneFor(row) === lane);
            const keyless = members.filter(
              (row) => row.pinnedAt == null && row.activeOrderKey == null,
            );
            const arranged = members.filter(
              (row) =>
                row.activeOrderKey != null &&
                (row.pinnedAt == null || !row.activeOrderKey.startsWith("0")),
            );
            return [
              lane,
              [
                ...sortActiveThreadsByOrderKey(keyless),
                ...sortActiveThreadsByOrderKey(arranged),
              ].map(({ id }) => id),
            ];
          }),
        );
      const before = lanes();
      const oldKeys = new Map(ids.map((id) => [id, f.row(id).activeOrderKey]));
      const steps: Array<Map<string | null, string[]>> = [];
      const placed = await placePersonalThread({
        ...input,
        reorder: async (thread, key) => {
          if (steps.length === 0) steps.push(lanes());
          const saved = await input.reorder(thread, key);
          if (saved) steps.push(lanes());
          return saved;
        },
      });
      counts.cases += 1;
      const settled = lanes();
      const stationary = (order: readonly string[] | undefined) =>
        (order ?? []).filter((id) => id !== movedId).join();
      let ok: boolean;
      if (placed) {
        const shown = (settled.get(destinationId) ?? []).filter(
          (id) => id === movedId || visible.includes(id),
        );
        const slot = shown.indexOf(movedId);
        ok =
          [...settled].every(
            ([lane, order]) => stationary(order) === stationary(before.get(lane)),
          ) &&
          shown[slot + (after ? -1 : 1)] === neighborId &&
          steps.every((step) =>
            [...step].every(([lane, order]) => {
              const first = steps[0]!.get(lane)!;
              const final = settled.get(lane)!;
              const materialized = f.orderWrites.some(({ id }) => {
                const previous = oldKeys.get(id);
                return (
                  laneFor(f.row(id)) === lane && (previous == null || previous.startsWith("0"))
                );
              });
              if (!materialized)
                return order.join() === first.join() || order.join() === final.join();
              const bounds = [first.indexOf(movedId), final.indexOf(movedId)];
              const index = order.indexOf(movedId);
              return (
                stationary(order) === stationary(first) &&
                index >= Math.min(...bounds) &&
                index <= Math.max(...bounds)
              );
            }),
          );
        counts.placed += 1;
        if (f.orderWrites.length > 1) counts.multiWrite += 1;
      } else {
        ok = f.orderWrites.length === 0;
        counts.rejected += 1;
      }
      if (!ok) counts.broken += 1;
    }
    expect(counts.broken).toBe(0);
    expect(counts.placed).toBeGreaterThan(0);
    expect(counts.rejected).toBeGreaterThan(0);
    expect(counts.multiWrite).toBeGreaterThan(0);
  });

  it.each(["reassignment of a3", "new lane member x"] as const)(
    "aborts before the next write after %s",
    async (change) => {
      const f = fixture(
        ["a1", "a2", "a3", "a4", "b1", "b2"],
        [...inLane(["a1", "a2", "a3", "a4"], "a"), ...inLane(["b1", "b2"], "b")],
        undefined,
        "a4",
      );
      keys(f, { a1: "m", a2: "m", a3: "m", a4: "t", b1: "j", b2: "lz" });
      const input = f.input("a", "a1", true);
      expect(
        await placePersonalThread({
          ...input,
          reorder: async (thread, key) => {
            const saved = await input.reorder(thread, key);
            if (f.orderWrites.length === 1) {
              if (change === "reassignment of a3") f.reassign("a3", "b");
              else f.add("x", "f", "a");
            }
            return saved;
          },
        }),
      ).toBe(false);
      expect(f.orderWrites).toEqual([{ id: "a1", orderKey: "dt" }]);
      expect(f.groupOrder("b")).toEqual(
        change === "reassignment of a3" ? ["b1", "b2", "a3"] : ["b1", "b2"],
      );
      if (change === "new lane member x") expect(f.groupOrder("a")).toContain("x");
      expect(f.positionFailures).toHaveLength(1);
      expect(f.positionFailures[0]!.assignmentSaved).toBe(false);
      expect(String(f.positionFailures[0]!.cause)).toMatch(/changed elsewhere/);
      expect(f.positionRejections).toEqual([]);
    },
  );

  it("stops when a hidden sibling's implied key becomes an identical stored key", async () => {
    const ids = ["h1", "h2", "a1", "a2", "a3", "a4"];
    const f = fixture(ids, inLane(ids, "a"), undefined, "a4");
    keys(f, { a1: "m", a2: "m", a3: "m", a4: "t" });
    f.setCreatedAt("h2", f.row("h1").createdAt);
    const input = snooze(snooze(f.input("a", "a1", true), "h1"), "h2");
    expect(f.groupOrder("a").slice(0, 2)).toEqual(["h1", "h2"]);
    const saved = await placePersonalThread({
      ...input,
      reorder: async (thread, key, expected) => {
        const result = await input.reorder(thread, key, expected);
        if (f.orderWrites.length === 1) f.setOrderKey("h1", activeThreadSortKey(f.row("h1")));
        return result;
      },
    });
    expect(f.groupOrder("a").slice(0, 2)).toEqual(["h2", "h1"]);
    expect(saved).toBe(false);
    expect(f.orderWrites).toHaveLength(1);
    expect(f.positionFailures).toHaveLength(1);
  });

  it("refuses a multi-write plan on an older environment before assigning or unpinning", async () => {
    const f = fixture(["a1", "a2", "a3", "u1"], inLane(["a1", "a2", "a3"], "a"), "u1", "u1");
    keys(f, { a1: "m", a2: "m", a3: "m", u1: "t" });
    const unpin = vi.fn(async () => true);
    expect(
      await placePersonalThread(
        f.input("a", "a1", true, {
          supportsExpectedPosition: () => false,
          unpin,
        }),
      ),
    ).toBe(false);
    expect(f.positionRejections).toHaveLength(1);
    expect(f.assignmentWrites).toEqual([]);
    expect(f.orderWrites).toEqual([]);
    expect(unpin).not.toHaveBeenCalled();
  });

  it.each(["assignment", "unpin", "reorder"] as const)(
    "abandons a held %s after 10 seconds while retaining the write fence",
    async (heldStage) => {
      vi.useFakeTimers();
      const gate = Promise.withResolvers<void>();
      try {
        const f = fixture(["a1", "a2", "a3", "u1"], inLane(["a1", "a2", "a3"], "a"), "u1", "u1");
        keys(f, { a1: "m", a2: "m", a3: "m", u1: "t" });
        const input = f.input("a", "a1", true);
        const onWaiting = vi.fn();
        const attempts: string[] = [];
        const hold = async (stage: typeof heldStage) => {
          attempts.push(stage);
          if (stage === heldStage) await gate.promise;
        };
        const first = placePersonalThread({
          ...input,
          onWaiting,
          controller: {
            ...input.controller,
            assign: async (...args) => {
              await hold("assignment");
              return input.controller.assign(...args);
            },
          },
          unpin: async () => {
            await hold("unpin");
            f.unpin();
            return true;
          },
          reorder: async (...args) => {
            await hold("reorder");
            return input.reorder(...args);
          },
        });
        await vi.advanceTimersByTimeAsync(9_999);
        expect(attempts.at(-1)).toBe(heldStage);
        expect(onWaiting).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(await first).toBe(false);
        expect(onWaiting).toHaveBeenCalledTimes(1);

        const same = () => placePersonalThread(f.input("b", null, false, { thread: f.row("a1") }));
        expect(await same()).toBe(false);
        const unrelated = fixture(
          undefined,
          undefined,
          undefined,
          "moved",
          EnvironmentId.make("unrelated"),
        );
        expect(await placePersonalThread(unrelated.input("a", null))).toBe(true);

        const acknowledgedPrefix = [...attempts];
        gate.resolve();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(attempts).toEqual(acknowledgedPrefix);
        expect(onWaiting).toHaveBeenCalledTimes(1);
        expect(f.orderWrites).toHaveLength(heldStage === "reorder" ? 1 : 0);
        expect(await same()).toBe(true);
      } finally {
        gate.resolve();
        vi.useRealTimers();
      }
    },
  );

  it("refuses an overlapping placement in the same environment without a notice", async () => {
    const ids = ["a1", "a2", "a3", "a4"];
    const f = fixture(ids, inLane(ids, "a"), undefined, "a4");
    keys(f, { a1: "c", a2: "m", a3: "q", a4: "t" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = f.input("a", "a1", true);
    const first = placePersonalThread({
      ...held,
      reorder: async (thread, key) => {
        await gate;
        return held.reorder(thread, key);
      },
    });
    const second = () => placePersonalThread(f.input("a", "a1", false, { thread: f.row("a3") }));
    expect(await second()).toBe(false);
    expect(f.orderWrites).toEqual([]);
    expect(f.positionRejections).toEqual([]);
    release();
    expect(await first).toBe(true);
    expect(await second()).toBe(true);
    expect(f.orderWrites).toEqual([
      { id: "a4", orderKey: "h" },
      { id: "a3", orderKey: "b" },
    ]);
  });

  it("returns null when the final order misses the requested slot", () => {
    const ids = ["a1", "a2", "a3", "u1"];
    const f = fixture(ids, inLane(["a1", "a2", "a3"], "a"), undefined, "u1");
    keys(f, { a1: "c", a2: "m", a3: "t" });
    const check = (orderKey: string) =>
      orderSafeWrites({
        roster: ids.map(f.row),
        lanesOf: () => ["visible:a"],
        movedId: shellKey(f.row("u1")),
        slot: {
          lane: "visible:a",
          visible: new Set(ids.map((id) => shellKey(f.row(id)))),
          neighborId: shellKey(f.row("a1")),
          after: true,
        },
        plan: [{ id: shellKey(f.row("u1")), orderKey }],
      });
    expect(check("p")).toBeNull();
    expect(check("g")).toEqual([{ id: shellKey(f.row("u1")), orderKey: "g" }]);
  });
});
