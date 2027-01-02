import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import { describe, expect, it } from "vite-plus/test";
import {
  collectBoundDispatcherThreadKeys,
  dispatcherPresentation,
  filterOutBoundDispatcherThreads,
  orderDispatcherHosts,
  resolveDispatcherHistoryChain,
  resolveDispatcherSelection,
  selectBoundDispatcherThreads,
  selectDispatcherHost,
  type DispatcherHost,
} from "./model";
import { observeDispatcherAlert, type DispatcherAlertSnapshot } from "./dispatcherAlertTransitions";

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");
const old = EnvironmentId.make("old");
const slot = {
  slot: "primary",
  revision: 0,
  binding: null,
  status: "unbound",
  modelSummary: null,
  previousThreadId: null,
} satisfies DispatcherSlotState;

function host(environmentId: EnvironmentId, state: Partial<DispatcherHost> = {}): DispatcherHost {
  return { environmentId, label: environmentId, available: true, slot, canRotate: true, ...state };
}

describe("Dispatcher failover", () => {
  it("defaults to the primary host, skips offline, older and failed hosts", () => {
    const hosts = [
      host(vps),
      host(old, { available: false, slot: undefined }),
      host(laptop, { available: false }),
      host(mini),
    ];
    expect(orderDispatcherHosts(hosts, laptop, []).map((value) => value.environmentId)).toEqual([
      laptop,
      vps,
      old,
      mini,
    ]);
    expect(
      selectDispatcherHost(orderDispatcherHosts(hosts, laptop, [laptop, old, mini, vps]), null)
        ?.environmentId,
    ).toBe(mini);
    expect(
      selectDispatcherHost(
        orderDispatcherHosts(
          [host(laptop, { slot: undefined, readiness: "failed" }), host(mini)],
          laptop,
          [],
        ),
        null,
      )?.environmentId,
    ).toBe(mini);
  });

  it("can inspect another live host and resumes automatic failover if it goes offline", () => {
    const hosts = [host(laptop), host(mini)];
    expect(selectDispatcherHost(hosts, mini)?.environmentId).toBe(mini);
    expect(
      selectDispatcherHost([host(laptop), host(mini, { available: false })], mini)?.environmentId,
    ).toBe(laptop);
    expect(selectDispatcherHost([host(laptop, { available: false })], null)).toBeUndefined();
  });

  const bound = {
    ...slot,
    status: "ready",
    binding: {
      threadId: ThreadId.make("dispatcher"),
      projectId: ProjectId.make("project"),
      threadCreatedAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
    },
  } satisfies DispatcherSlotState;
  const connecting = host(laptop, { slot: undefined, readiness: "loading" });

  it("holds failover while the preferred host is still connecting", () => {
    const selection = resolveDispatcherSelection([connecting, host(mini, { slot: bound })], null);
    expect(selection.host).toBeUndefined();
    expect(selection.awaiting?.environmentId).toBe(laptop);
    // Once it answers, the preferred host wins without a detour through the secondary.
    expect(
      selectDispatcherHost([host(laptop, { slot: bound }), host(mini, { slot: bound })], null)
        ?.environmentId,
    ).toBe(laptop);
    expect(dispatcherPresentation(undefined, true)).toMatchObject({ tone: "unavailable" });
  });

  it("fails over at once when the preferred host fails, disconnects or reports a broken slot", () => {
    const secondary = host(mini, { slot: bound });
    for (const preferred of [
      host(laptop, { slot: undefined, readiness: "failed" }),
      host(laptop, { slot: undefined, available: false, readiness: "offline" }),
      host(laptop, { slot: undefined, canRotate: false, readiness: "missing_permissions" }),
      host(laptop, { readiness: "needs_setup" }),
      host(laptop, { slot: { ...bound, status: "needs_reset" }, readiness: "needs_reset" }),
    ]) {
      const selection = resolveDispatcherSelection([preferred, secondary], null);
      expect(selection.awaiting).toBeUndefined();
      expect(selection.host?.environmentId).toBe(mini);
    }
  });

  it("does not hold for a lower-priority host and lets an explicit inspection override", () => {
    const secondary = host(mini, { slot: bound });
    expect(
      resolveDispatcherSelection(
        [secondary, host(vps, { slot: undefined, readiness: "loading" })],
        null,
      ).host?.environmentId,
    ).toBe(mini);
    expect(resolveDispatcherSelection([connecting, secondary], mini)).toEqual({
      host: secondary,
      awaiting: undefined,
    });
  });
});

it("tells a Dispatcher that is recovering from one that stays failed", () => {
  const failed = { ...slot, status: "needs_reset", issueReason: "run_failed" } as const;
  const labelFor = (state: string) =>
    dispatcherPresentation(
      { ...failed, recovery: { runId: RunId.make("failed-run"), state } },
      true,
    ).label;
  expect(labelFor("recovering")).not.toEqual(labelFor("waiting"));
  // A server that does not recover by itself, and any later state, read as a failure.
  expect(dispatcherPresentation(failed, true).label).toEqual(labelFor("waiting"));
  expect(labelFor("a-later-state")).toEqual(labelFor("waiting"));
});

it("baselines the first snapshot and alerts only once per failed run", () => {
  const first = { kind: "run_failed", key: "run-1" } as const;
  const next = { kind: "run_failed", key: "run-2" } as const;
  const baseline = observeDispatcherAlert(undefined, first);
  expect(baseline.notify).toBe(false);
  const cleared = observeDispatcherAlert(baseline.cursor, null);
  expect(observeDispatcherAlert(cleared.cursor, first).notify).toBe(false);
  const newest = observeDispatcherAlert(cleared.cursor, next);
  expect(newest.notify).toBe(true);
  expect(observeDispatcherAlert(newest.cursor, next).notify).toBe(false);
  expect(observeDispatcherAlert(newest.cursor, first).notify).toBe(false);
});

it.each(["needs_checkout", "needs_reset", "unavailable"] as const)(
  "alerts when entering %s and after its recovery",
  (kind) => {
    const issue: DispatcherAlertSnapshot = { kind, key: "slot" };
    const baseline = observeDispatcherAlert(undefined, null);
    const changed = observeDispatcherAlert(baseline.cursor, issue);
    expect(changed.notify).toBe(true);
    expect(observeDispatcherAlert(changed.cursor, issue).notify).toBe(false);
    const recovered = observeDispatcherAlert(changed.cursor, null);
    expect(observeDispatcherAlert(recovered.cursor, issue).notify).toBe(true);
  },
);

describe("Dispatcher retired thread sidebar hiding and history chain", () => {
  const currentThread = ThreadId.make("dispatcher-current");
  const prevThread = ThreadId.make("dispatcher-prev");
  const olderThread = ThreadId.make("dispatcher-older");
  const standbyThread = ThreadId.make("dispatcher-standby");
  const legacyPrevThread = ThreadId.make("dispatcher-legacy-prev");
  const normalThread = ThreadId.make("normal-thread");

  const primaryHost = host(mini, {
    slot: {
      ...slot,
      status: "ready",
      revision: 3,
      binding: {
        threadId: currentThread,
        projectId: ProjectId.make("project"),
        threadCreatedAt: "2027-01-01T00:00:00Z",
        updatedAt: "2027-01-01T00:00:00Z",
        threadTitle: "Dispatcher-01/01",
      },
      previousThreadId: prevThread,
      history: [
        {
          threadId: prevThread,
          threadCreatedAt: "2026-12-31T00:00:00Z",
          title: "Dispatcher-12/31",
          retiredAt: "2027-01-01T00:00:00Z",
        },
        {
          threadId: olderThread,
          threadCreatedAt: "2026-12-30T00:00:00Z",
          title: "Dispatcher-12/30",
          retiredAt: "2026-12-31T00:00:00Z",
        },
      ],
    },
  });

  const legacyHost = host(vps, {
    slot: {
      ...slot,
      status: "ready",
      revision: 2,
      binding: {
        threadId: standbyThread,
        projectId: ProjectId.make("project"),
        threadCreatedAt: "2027-01-01T00:00:00Z",
        updatedAt: "2027-01-01T00:00:00Z",
      },
      previousThreadId: legacyPrevThread,
    },
  });

  it("collects bound, history, and previousThreadId keys across hosts while preserving search selection", () => {
    const keys = collectBoundDispatcherThreadKeys([primaryHost, legacyHost]);
    const threads = [
      { environmentId: mini, id: currentThread },
      { environmentId: mini, id: prevThread },
      { environmentId: mini, id: olderThread },
      { environmentId: mini, id: normalThread },
      { environmentId: vps, id: standbyThread },
      { environmentId: vps, id: legacyPrevThread },
      // Same thread ID on another environment must not be hidden.
      { environmentId: laptop, id: prevThread },
    ];

    expect(filterOutBoundDispatcherThreads(threads, keys)).toEqual([
      { environmentId: mini, id: normalThread },
      { environmentId: laptop, id: prevThread },
    ]);
    expect(selectBoundDispatcherThreads(threads, keys)).toEqual([
      { environmentId: mini, id: currentThread },
      { environmentId: mini, id: prevThread },
      { environmentId: mini, id: olderThread },
      { environmentId: vps, id: standbyThread },
      { environmentId: vps, id: legacyPrevThread },
    ]);
  });

  it("resolves history chain only for the currently bound Dispatcher thread", () => {
    expect(resolveDispatcherHistoryChain(primaryHost, currentThread)).toEqual([
      {
        environmentId: mini,
        threadId: prevThread,
        title: "Dispatcher-12/31",
        threadCreatedAt: "2026-12-31T00:00:00Z",
        retiredAt: "2027-01-01T00:00:00Z",
      },
      {
        environmentId: mini,
        threadId: olderThread,
        title: "Dispatcher-12/30",
        threadCreatedAt: "2026-12-30T00:00:00Z",
        retiredAt: "2026-12-31T00:00:00Z",
      },
    ]);
    // Older servers without `history` fall back to `previousThreadId`.
    expect(resolveDispatcherHistoryChain(legacyHost, standbyThread)).toEqual([
      {
        environmentId: vps,
        threadId: legacyPrevThread,
        title: null,
        threadCreatedAt: null,
        retiredAt: "2027-01-01T00:00:00Z",
      },
    ]);
    // Retired threads and non-Dispatcher threads receive no history chain.
    expect(resolveDispatcherHistoryChain(primaryHost, prevThread)).toEqual([]);
    expect(resolveDispatcherHistoryChain(primaryHost, normalThread)).toEqual([]);
    expect(resolveDispatcherHistoryChain(undefined, currentThread)).toEqual([]);
  });
});
