import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  groupPersonalThreads,
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { expect, it, vi, describe } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { makeThreadFixture } from "../../test-fixtures";
import { placePersonalThread, type PersonalThreadPlacementInput } from "./personalThreadPlacement";
import {
  orderPersonalUnassignedThreads,
  orderPersonalWorkstreamThreads,
  personalSidebarRoster,
  personalSidebarRosterTotals,
  personalSidebarSummaryThreads,
  personalSidebarUnsettledThreads,
  summarizePersonalThreads,
} from "./personalPresentation";
import {
  PERSONAL_WORKSTREAM_PALETTE,
  personalWorkstreamAutomaticColors,
  personalWorkstreamGroupColors,
} from "./personalRail";

it("excludes snoozed input from work stream attention until wake without losing membership", () => {
  const thread = makeThreadFixture({
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-11-16T12:00:00.000Z",
    snoozedAt: "2026-11-16T13:00:00.000Z",
    snoozedUntil: "2026-11-16T15:00:00.000Z",
  });
  expect(summarizePersonalThreads([thread, thread], Date.parse("2026-11-16T14:00:00Z"))).toEqual({
    total: 1,
    running: 0,
    attention: 0,
    failed: 0,
    done: 0,
  });
  expect(summarizePersonalThreads([thread], Date.parse("2026-11-16T15:00:00Z")).attention).toBe(1);
});

it("counts each non-settled member once, including snoozed, pinned and working members", () => {
  const at = "2026-11-17T12:00:00Z";
  const active = makeThreadFixture({ title: "Active" });
  const pinned = { ...active, id: "pin" as typeof active.id, pinnedAt: at };
  const working = { ...active, id: "working" as typeof active.id };
  const snoozed = {
    ...active,
    id: "snoozed" as typeof active.id,
    snoozedAt: at,
    snoozedUntil: "2026-11-18T12:00:00Z",
  };
  const settled = {
    ...active,
    id: "settled" as typeof active.id,
    settledOverride: "settled" as const,
  };
  const otherEnvironment = {
    ...active,
    environmentId: "other-environment" as typeof active.environmentId,
  };
  const members = [active, pinned, working, snoozed, settled, otherEnvironment];
  const state: PersonalWorkstreamsState = {
    workstreams: ["sync", "empty"].map((id) => ({
      id,
      name: id,
      lifecycle: "active" as const,
      color: null,
      orderKey: id,
      createdAt: at,
      updatedAt: at,
    })),
    environments: [],
    pendingThreadKeys: new Set(),
    canCreate: true,
    assignmentsByThreadKey: new Map(
      members.map((thread) => [
        personalThreadKey(thread),
        { threadId: thread.id, workstreamId: "sync", revision: 1, updatedAt: at },
      ]),
    ),
  };
  const totals = personalSidebarRosterTotals(state, [...members, active, snoozed]);
  expect(totals.get("sync")).toBe(5);
  expect(totals.get("empty")).toBe(0);
  expect(personalSidebarUnsettledThreads(members)).toEqual([
    active,
    pinned,
    working,
    snoozed,
    otherEnvironment,
  ]);
  // Attention candidates still exclude snoozed and settled rows; the footnote does not.
  expect(personalSidebarSummaryThreads(members, at)).toHaveLength(4);
  expect(personalSidebarRosterTotals(state, [active]).get("sync")).toBe(1);
  expect(personalSidebarRosterTotals(state, []).get("sync")).toBe(0);
});

it("keeps all three assigned threads together even when pinned or on the working shelf", () => {
  const at = "2026-11-17T12:00:00Z";
  const active = makeThreadFixture({ title: "Active" });
  const pinned = { ...active, id: "pinned" as typeof active.id, pinnedAt: at };
  const working = { ...active, id: "working" as typeof active.id };
  const loosePin = { ...pinned, id: "unassigned-pin" as typeof active.id };
  const looseWorking = { ...working, id: "unassigned-working" as typeof active.id };
  const state: PersonalWorkstreamsState = {
    workstreams: [
      {
        id: "sync",
        name: "JC Sync",
        lifecycle: "active",
        color: null,
        orderKey: "n",
        createdAt: at,
        updatedAt: at,
      },
    ],
    environments: [],
    pendingThreadKeys: new Set(),
    canCreate: true,
    assignmentsByThreadKey: new Map(
      [active, pinned, working].map((thread) => [
        personalThreadKey(thread),
        { threadId: thread.id, workstreamId: "sync", revision: 1, updatedAt: at },
      ]),
    ),
  };
  const result = personalSidebarRoster(state, {
    activeThreads: [active],
    pinnedThreads: [pinned, loosePin],
    workingThreads: [working, looseWorking],
  });
  expect(result.activeThreads).toEqual([pinned, loosePin, active, working]);
  expect(result.pinnedThreads).toEqual([]);
  expect(result.workingThreads).toEqual([looseWorking]);
  const grouped = groupPersonalThreads(state, result.activeThreads);
  expect(grouped.ungrouped).toEqual([loosePin]);
  expect(grouped.groups[0]?.threads).toEqual([pinned, active, working]);
  expect(pinned.pinnedAt).toBe(at);
  const settled = {
    ...active,
    id: "settled" as typeof active.id,
    settledOverride: "settled" as const,
  };
  const snoozed = {
    ...active,
    id: "snoozed" as typeof active.id,
    snoozedAt: at,
    snoozedUntil: "2026-11-18T12:00:00Z",
  };
  expect(personalSidebarSummaryThreads([active, pinned, working, settled, snoozed], at)).toEqual([
    active,
    pinned,
    working,
  ]);
  expect(personalSidebarSummaryThreads([snoozed], "2026-11-18T12:00:00Z")).toEqual([snoozed]);
});

const pin = { pinnedAt: "2026-11-17T12:00:00.000Z" };
const pinAtBottom = makeThreadFixture({
  id: ThreadId.make("pin-bottom"),
  ...pin,
  pinOrderKey: "t",
});
const pinAtTop = makeThreadFixture({ id: ThreadId.make("pin-top"), ...pin, pinOrderKey: "m" });
const arranged = makeThreadFixture({ id: ThreadId.make("arranged"), activeOrderKey: "c" });
const legacyLeadingKey = makeThreadFixture({
  id: ThreadId.make("legacy"),
  activeOrderKey: "0c",
});
const newThread = makeThreadFixture({
  id: ThreadId.make("new"),
  createdAt: "2026-11-18T12:00:00.000Z",
  activeOrderKey: null,
});

it.each([
  { label: "empty", input: [], expected: [] },
  { label: "pins only", input: [pinAtBottom, pinAtTop], expected: [pinAtTop, pinAtBottom] },
  {
    label: "unpinned only",
    input: [arranged, legacyLeadingKey, newThread],
    expected: [newThread, legacyLeadingKey, arranged],
  },
  {
    label: "mixed",
    input: [arranged, pinAtBottom, legacyLeadingKey, pinAtTop, newThread],
    expected: [pinAtTop, pinAtBottom, newThread, legacyLeadingKey, arranged],
  },
])("orders $label Workstream threads", ({ input, expected }) => {
  const original = [...input];
  expect(orderPersonalWorkstreamThreads(input)).toEqual(expected);
  expect(orderPersonalUnassignedThreads(input)).toEqual(expected);
  expect(input).toEqual(original);
});

const anchor = "2026-01-01T00:00:00.000Z";

function tiedLane() {
  const state: PersonalWorkstreamsState = {
    workstreams: [],
    environments: [],
    assignmentsByThreadKey: new Map(),
    pendingThreadKeys: new Set(),
    canCreate: false,
  };
  let rows = ["c", "b", "a", "moved"].map((id) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      createdAt: anchor,
      activeOrderKey: id === "moved" ? "t" : null,
    }),
  );
  const apply = (id: ThreadId, activeOrderKey: string) => {
    rows = rows.map((row) => (row.id === id ? { ...row, activeOrderKey } : row));
  };
  const save = vi.fn<PersonalThreadPlacementInput["reorder"]>(async (thread, key) => {
    apply(thread.id, key);
    return true;
  });
  const onPositionFailure = vi.fn();
  const onPositionRejected = vi.fn();
  const input = (): PersonalThreadPlacementInput => ({
    thread: rows.find(({ id }) => id === "moved")!,
    destinationId: null,
    neighbor: rows.find(({ id }) => id === "a")!,
    after: true,
    state,
    live: { state: () => state },
    savedOrder: { state, readRoster: () => rows },
    activeThreads: orderPersonalUnassignedThreads(rows),
    orderRoster: rows,
    activeKeysById: new Map(),
    reorderableKeys: new Set(
      rows.map((row) => scopedThreadKey(scopeThreadRef(row.environmentId, row.id))),
    ),
    allowReorder: true,
    controller: { canAssign: () => false, assign: vi.fn() },
    canOperate: () => true,
    supportsExpectedPosition: () => true,
    reorder: save,
    onAssignmentFailure: vi.fn(),
    onPositionFailure,
    onPositionRejected,
  });
  const order = () => orderPersonalUnassignedThreads(rows).map(({ id }) => id);
  return { input, order, apply, save, onPositionFailure, onPositionRejected };
}

it.each([true, false])(
  "blocks a repeated move between tied anchors and replans after reconnect (second write landed: %s)",
  async (landed) => {
    const lane = tiedLane();
    const lostReply = new Error("Connection lost");
    const retryDuringWrite = vi.fn<PersonalThreadPlacementInput["reorder"]>();
    let repeated: boolean | undefined;
    const reorder = vi.fn<PersonalThreadPlacementInput["reorder"]>(async (...args) => {
      if (args[0].id !== "b") return lane.save(...args);
      repeated = await placePersonalThread({ ...lane.input(), reorder: retryDuringWrite });
      throw lostReply;
    });
    expect(lane.order()).toEqual(["a", "b", "c", "moved"]);
    expect(await placePersonalThread({ ...lane.input(), reorder })).toBe(false);
    expect(repeated).toBe(false);
    expect(retryDuringWrite).not.toHaveBeenCalled();
    expect(lane.onPositionRejected).not.toHaveBeenCalled();
    expect(lane.onPositionFailure.mock.calls).toEqual([[false, lostReply]]);
    const expected = { orderKey: null, anchorEpochMs: Date.parse(anchor) };
    expect(reorder.mock.calls.map(([row, , guard]) => [row.id, guard])).toEqual([
      ["c", expected],
      ["b", expected],
    ]);
    expect(lane.order()).toEqual(["a", "b", "c", "moved"]);

    // Only the refreshed roster reveals whether the unacknowledged write landed.
    if (landed) lane.apply(ThreadId.make("b"), reorder.mock.calls[1]![1]);
    lane.save.mockClear();
    expect(await placePersonalThread(lane.input())).toBe(true);
    expect(lane.save.mock.calls.map(([row]) => row.id)).toEqual(
      landed ? ["moved"] : ["b", "moved"],
    );
    expect(lane.order()).toEqual(["a", "moved", "b", "c"]);
  },
);

it("stops before the first order write when a snoozed sibling arrives during unpin", async () => {
  const lane = tiedLane();
  const input = lane.input();
  const pinned = { ...input.thread, pinnedAt: anchor };
  const others = input.orderRoster.filter(({ id }) => id !== pinned.id);
  let roster = [...others, pinned];
  const unpin = vi.fn(async () => {
    const sleeper = makeThreadFixture({
      id: ThreadId.make("sleeper"),
      snoozedUntil: "2098-01-01T00:00:00.000Z",
    });
    roster = [...others, input.thread, sleeper];
    return true;
  });
  const placed = await placePersonalThread({
    ...input,
    thread: pinned,
    activeThreads: orderPersonalUnassignedThreads(others),
    orderRoster: roster,
    savedOrder: { state: input.state, readRoster: () => roster },
    unpin,
  });
  expect(unpin).toHaveBeenCalledOnce();
  expect(placed).toBe(false);
  expect(lane.save).not.toHaveBeenCalled();
  expect(lane.onPositionFailure).toHaveBeenCalledExactlyOnceWith(
    false,
    expect.objectContaining({ message: expect.stringMatching(/lane changed elsewhere/i) }),
  );
});

describe("personal Workstream group colors", () => {
  it("keeps identity colors through reorder, rename and repeated selection", () => {
    const items = PERSONAL_WORKSTREAM_PALETTE.map((_, index) => ({
      id: `work-${index}`,
      name: `Workstream ${index}`,
      color: null,
    }));
    const original = personalWorkstreamAutomaticColors(items);
    expect(new Set(original.values()).size).toBe(PERSONAL_WORKSTREAM_PALETTE.length);
    const changed = items
      .toReversed()
      .map((item) => ({ ...item, name: "Renamed", color: "#ABCDEF" }));
    expect(personalWorkstreamAutomaticColors(changed)).toEqual(original);
  });

  it("continues assigning palette colors when the number of groups exceeds the palette", () => {
    const items = Array.from({ length: PERSONAL_WORKSTREAM_PALETTE.length + 7 }, (_, index) => ({
      id: String(index),
    }));
    const assigned = personalWorkstreamAutomaticColors(items);
    expect(assigned.size).toBe(items.length);
    expect(new Set(assigned.values())).toEqual(
      new Set(PERSONAL_WORKSTREAM_PALETTE.map(({ color }) => color)),
    );
  });

  it("preserves an explicit hex selection and restores the identity color when cleared", () => {
    const item = { id: "work-a", color: null };
    const assigned = personalWorkstreamAutomaticColors([item]).get(item.id);
    const automatic = personalWorkstreamGroupColors(item, assigned);
    const custom = personalWorkstreamGroupColors({ ...item, color: "#AABBCC" }, assigned);
    expect(custom).toEqual({
      color: "#AABBCC",
      automaticColor: automatic.color,
      rail: "color-mix(in srgb, #AABBCC 70%, var(--sidebar))",
    });
    expect(personalWorkstreamGroupColors(item).color).toBe(custom.automaticColor);
  });
});
