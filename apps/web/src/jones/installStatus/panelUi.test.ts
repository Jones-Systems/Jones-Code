import { EnvironmentId } from "@t3tools/contracts";
import type { JonesInstallPlanState } from "@t3tools/contracts/jones/installPlan";
import { startPlan } from "@t3tools/client-runtime/jones/install-plan";
import { describe, expect, it, vi } from "vite-plus/test";
import { createInstallStatusStore, type InstallStatusDevice } from "./panelUi";

const plan = startPlan({
  planId: "11111111-1111-4111-8111-111111111111",
  origin: "update-button",
  target: {
    repository: "Jones-Systems/Jones-Code",
    sourceSha: "a".repeat(40),
    sourceTree: "b".repeat(40),
    version: "1.2.0",
  },
  from: { version: "1.1.0" },
  laptopEnvironmentId: EnvironmentId.make("laptop"),
  select: [],
  now: "2026-10-27T04:00:00Z",
});
const state = (
  current: JonesInstallPlanState["current"],
  last: JonesInstallPlanState["last"] = null,
): JonesInstallPlanState => ({
  schema: 1,
  current,
  last,
  laptop: { observedAt: "2026-10-27T04:00:00Z", activationBlocked: false },
  view: { complete: false },
});

describe("join check history", () => {
  it("keeps one blocker for each current device and restarts its clock when the code changes", () => {
    const firstSeenAt = "2026-10-27T04:00:00.000Z";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(firstSeenAt));
    try {
      const store = createInstallStatusStore();
      const id = EnvironmentId.make("mini");
      const device: InstallStatusDevice = {
        environmentId: id,
        label: "Mini",
        canOperate: false,
        observation: { freshness: "loading", state: null },
      };
      const record = () => store.get().joinCheckHistory[id];
      store.update({ devices: [device] });
      const first = record();
      expect(first).toMatchObject({ code: "status_loading", firstSeenAt });
      store.update({ devices: [device] });
      expect(record()).toBe(first);

      const next = Date.parse(firstSeenAt) + 1000;
      clock.mockReturnValue(next);
      store.update({ devices: [device] });
      expect(record()).toMatchObject({
        firstSeenAt,
        lastSeenAt: new Date(next).toISOString(),
      });
      const stale = { ...device, observation: { freshness: "stale" as const, state: null } };
      store.update({ devices: [stale] });
      expect(record()).toMatchObject({
        code: "status_stale",
        firstSeenAt: new Date(next).toISOString(),
        lastSeenAt: new Date(next).toISOString(),
      });
      store.update({ devices: [] });
      expect(store.get().joinCheckHistory).toEqual({});
    } finally {
      clock.mockRestore();
    }
  });
});

describe("renderer read ordering", () => {
  it("keeps newer membership when an earlier native read replies after an Edit event", () => {
    const store = createInstallStatusStore();
    const selected = {
      environmentId: EnvironmentId.make("vps"),
      label: "VPS",
      route: "operations" as const,
      membership: "selected" as const,
      addedAt: "2026-10-27T04:01:00Z",
      operations: [],
    };
    store.update({ native: state({ ...plan, revision: 2, devices: [selected] }) });
    store.update({ native: state({ ...plan, revision: 1 }) });
    expect(store.get().native?.current?.devices.map((d) => d.label)).toEqual(["VPS"]);
    expect(store.get().native?.current?.revision).toBe(2);
  });
  it("does not resurrect a dismissed plan from a delayed read or reopen it as editable", () => {
    const store = createInstallStatusStore();
    store.update({ native: state(null, { ...plan, dismissedAt: "2026-10-27T04:05:00Z" }) });
    store.update({ native: state(plan) });
    store.open(true);
    expect(store.get().native?.current).toBeNull();
    expect(store.get().showLast).toBe(true);
  });
  it("remembers collapse independently for each plan", () => {
    const store = createInstallStatusStore();
    store.update({ native: state(plan) });
    store.open();
    store.collapse(true);
    store.update({
      native: state({
        ...plan,
        planId: "22222222-2222-4222-8222-222222222222",
        createdAt: "2026-10-27T04:06:00Z",
      }),
    });
    store.open();
    expect(store.get().collapsed).toBe(false);
  });

  it("orders empty, current, and archive-only updates by the desk document revision", () => {
    const store = createInstallStatusStore();
    const closed = { ...plan, dismissedAt: "2026-10-27T04:05:00Z", revision: 4 };
    const history = {
      planId: plan.planId,
      revision: closed.revision,
      targetVersion: plan.target.version,
      closedAt: closed.dismissedAt,
      pendingLaptop: true,
      pendingDevices: [],
    };
    store.update({ native: { ...state(plan), documentRevision: 4 } });
    store.update({ native: { ...state(null), documentRevision: 3 } });
    expect(store.get().native?.current?.planId).toBe(plan.planId);
    store.update({
      native: { ...state(null, closed), documentRevision: 5, recoveryHistory: [history] },
    });
    store.open(true, plan.planId);
    store.update({ native: { ...state(null, closed), documentRevision: 5 }, historyPlan: closed });
    const later = { ...closed, revision: 5 };
    store.update({
      native: {
        ...state(null, closed),
        documentRevision: 6,
        recoveryHistory: [{ ...history, revision: 5 }],
      },
      historyPlan: later,
    });
    store.update({
      native: { ...state(null, closed), documentRevision: 5, recoveryHistory: [history] },
      historyPlan: closed,
    });
    expect(store.get().native?.documentRevision).toBe(6);
    expect(store.get().historyPlan?.revision).toBe(5);
    store.open(true, "different-plan");
    expect(store.get().historyPlan).toBeNull();
    store.bindDesk("previous-desk");
    store.bindDesk("replacement-desk");
    store.update({ native: { ...state(null), documentRevision: 1 } });
    expect(store.get().native?.documentRevision).toBe(1);
    expect(store.get().historyPlanId).toBeNull();
  });

  it("keeps a newer storage refusal until a fresh writable read of the same revision", () => {
    const store = createInstallStatusStore();
    const writable = { ...state(plan), documentRevision: 4 };
    store.update({ native: writable });
    store.update({
      native: {
        ...state(null),
        laptop: { ...writable.laptop, observedAt: "2026-10-27T04:00:02Z" },
        readOnly: { code: "invalid", message: "Storage unavailable" },
      },
      nativeRefusal: "Storage unavailable",
    });
    store.update({ native: writable, nativeRefusal: null });
    expect(store.get().native?.current?.planId).toBe(plan.planId);
    expect(store.get().native?.readOnly?.message).toBe("Storage unavailable");
    expect(store.get().nativeRefusal).toBe("Storage unavailable");
    store.update({
      native: {
        ...writable,
        laptop: { ...writable.laptop, observedAt: "2026-10-27T04:00:03Z" },
      },
      nativeRefusal: null,
    });
    expect(store.get().native?.readOnly).toBeUndefined();
    expect(store.get().nativeRefusal).toBeNull();
  });
});
