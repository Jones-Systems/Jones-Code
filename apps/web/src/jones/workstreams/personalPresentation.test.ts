import {
  groupPersonalThreads,
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { makeThreadFixture } from "../../test-fixtures";
import {
  orderPersonalUnassignedThreads,
  orderPersonalWorkstreamThreads,
  personalSidebarRoster,
  personalSidebarRosterTotals,
  personalSidebarSummaryThreads,
  personalSidebarUnsettledThreads,
  summarizePersonalThreads,
} from "./personalPresentation";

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
