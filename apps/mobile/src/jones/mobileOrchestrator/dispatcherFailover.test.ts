import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import { describe, expect, it } from "vite-plus/test";

import {
  dispatcherHostOrder,
  dispatcherSelectionBlocker,
  resolveDispatcherHost,
} from "./dispatcherFailover";

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");
const testServer = EnvironmentId.make("test-server");
const miniThread = ThreadId.make("mini-dispatcher");
const laptopThread = ThreadId.make("laptop-dispatcher");
const slot = (
  threadId: ThreadId,
  status: DispatcherSlotState["status"] = "ready",
): DispatcherSlotState => ({
  slot: "primary",
  revision: 1,
  status,
  binding: {
    threadId,
    projectId: ProjectId.make("fixture"),
    threadCreatedAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
  previousThreadId: null,
  modelSummary: null,
});

describe("Dispatcher failover", () => {
  it("selects the next reachable server in the saved order and returns to the primary", () => {
    const order = dispatcherHostOrder([laptop, mini, vps, testServer], undefined, [vps, laptop]);
    const preferred = {
      environmentId: laptop,
      reachable: false,
      supported: true,
      slot: slot(laptopThread),
    };
    const alternate = {
      environmentId: mini,
      reachable: true,
      supported: true,
      slot: slot(miniThread, "routing"),
    };
    expect(order).toEqual([laptop, mini, vps, testServer]);
    expect(resolveDispatcherHost([alternate, preferred], order, undefined).target).toEqual({
      environmentId: mini,
      threadId: miniThread,
    });
    expect(
      resolveDispatcherHost([alternate, { ...preferred, reachable: true }], order, undefined)
        .target,
    ).toEqual({
      environmentId: laptop,
      threadId: laptopThread,
    });
  });

  it("uses the local preference only for a connected server known to predate slots", () => {
    const legacy = { environmentId: laptop, threadId: laptopThread };
    const host = { environmentId: laptop, reachable: true, supported: false };
    const order = dispatcherHostOrder(undefined, legacy.environmentId, [mini, laptop]);
    expect(resolveDispatcherHost([host], order, legacy).target).toEqual(legacy);
    expect(
      resolveDispatcherHost([{ ...host, supported: undefined }], order, legacy).target,
    ).toBeNull();
    expect(resolveDispatcherHost([{ ...host, supported: true }], order, legacy).target).toBeNull();
  });

  it("prefers a healthy first-party slot over both a broken primary and a legacy binding", () => {
    const preferred = {
      environmentId: laptop,
      reachable: true,
      supported: true,
      slot: slot(laptopThread, "needs_reset"),
    };
    const legacy = { environmentId: vps, threadId: laptopThread };
    const hosts = [
      preferred,
      { environmentId: vps, reachable: true, supported: false },
      { environmentId: mini, reachable: true, supported: true, slot: slot(miniThread, "routing") },
    ];
    expect(resolveDispatcherHost(hosts, [laptop, vps, mini], legacy)).toEqual({
      target: { environmentId: mini, threadId: miniThread },
      setupEnvironmentId: laptop,
      awaitingEnvironmentId: null,
    });
  });

  it("follows a server-side rotation and offers setup for a failed binding", () => {
    const preferred = {
      environmentId: laptop,
      reachable: true,
      supported: true,
      slot: slot(laptopThread, "needs_reset"),
    };
    const order = [laptop, mini];
    expect(resolveDispatcherHost([preferred], order, undefined)).toEqual({
      target: null,
      setupEnvironmentId: laptop,
      awaitingEnvironmentId: null,
    });
    const nextThread = ThreadId.make("rotated-dispatcher");
    const rotated = { ...slot(nextThread), revision: 2, previousThreadId: laptopThread };
    expect(
      resolveDispatcherHost([{ ...preferred, slot: rotated }], order, undefined).target?.threadId,
    ).toBe(nextThread);
  });
});

describe("Dispatcher startup failover hold", () => {
  const order = [laptop, mini];
  const secondary = {
    environmentId: mini,
    reachable: true,
    supported: true,
    readiness: "ready",
    slot: slot(miniThread),
  } as const;
  const connecting = {
    environmentId: laptop,
    reachable: true,
    supported: true,
    readiness: "loading",
  } as const;

  it("holds a send while the preferred host awaits its first slot, then routes to it", () => {
    expect(resolveDispatcherHost([connecting, secondary], order, undefined)).toEqual({
      target: null,
      setupEnvironmentId: null,
      awaitingEnvironmentId: laptop,
    });
    expect(
      resolveDispatcherHost(
        [{ ...connecting, readiness: "ready", slot: slot(laptopThread) }, secondary],
        order,
        undefined,
      ).target,
    ).toEqual({ environmentId: laptop, threadId: laptopThread });
  });

  it("fails over at once when the preferred host fails, disconnects or needs setup", () => {
    for (const preferred of [
      { ...connecting, readiness: "failed" },
      { ...connecting, reachable: false },
      { ...connecting, supported: undefined },
      { ...connecting, readiness: "needs_setup", slot: slot(laptopThread, "unbound") },
      { ...connecting, readiness: "needs_reset", slot: slot(laptopThread, "needs_reset") },
    ] as const) {
      expect(resolveDispatcherHost([preferred, secondary], order, undefined)).toMatchObject({
        target: { environmentId: mini, threadId: miniThread },
        awaitingEnvironmentId: null,
      });
    }
  });

  it("does not hold for a lower-priority host", () => {
    expect(
      resolveDispatcherHost([secondary, { ...connecting }], [mini, laptop], undefined).target,
    ).toEqual({ environmentId: mini, threadId: miniThread });
  });
});

describe("Dispatcher selection", () => {
  const host = { environmentId: mini, reachable: true, supported: true } as const;

  it("reports a failed slot subscription apart from one still connecting", () => {
    expect(dispatcherSelectionBlocker({ ...host, readiness: "failed" })).toBe(
      "subscription_failed",
    );
    expect(dispatcherSelectionBlocker({ ...host, readiness: "loading" })).toBe("connecting");
    expect(dispatcherSelectionBlocker({ ...host, supported: undefined })).toBe("connecting");
    expect(dispatcherSelectionBlocker({ ...host, reachable: false })).toBe("connecting");
    expect(dispatcherSelectionBlocker(undefined)).toBe("connecting");
  });

  it("lets a host with a slot, or a legacy host, take the change", () => {
    expect(
      dispatcherSelectionBlocker({ ...host, readiness: "ready", slot: slot(miniThread) }),
    ).toBe(null);
    expect(dispatcherSelectionBlocker({ ...host, supported: false })).toBe(null);
  });
});
