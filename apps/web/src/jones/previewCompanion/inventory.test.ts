import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ThreadId,
  type DesktopCompanionState,
  type PreviewSessionSnapshot,
  type PreviewCompanionThreadSelectionResponse,
} from "@t3tools/contracts";
import { nativeCompanionRendering, mergeCompanionSessions } from "./inventory.ts";
import type { CompanionQuery } from "./state.ts";
import type { PreviewEvent, PreviewListResult } from "@t3tools/contracts";
import { applyCompanionSessionEvent } from "./snapshot.ts";
import { LOCALITY_PROBE_RETRIES, retryLocalityProbe } from "./forwardLocality.ts";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const snapshot: PreviewSessionSnapshot = {
  threadId,
  tabId: "tab",
  runtime: "server",
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-08T00:00:00Z",
};
const state: DesktopCompanionState = {
  config: { enabled: true, environmentId, hostId: "mini", label: "Mini", browserOnly: true },
  status: "online",
  connectionGeneration: 2,
  assignments: [{ threadId, tabId: "tab" }],
};
const binding = (
  hostId: string | null,
): CompanionQuery<PreviewCompanionThreadSelectionResponse> => ({
  status: "ready",
  value: { selection: null, effective: { _tag: "server" }, tabs: [{ tabId: "tab", hostId }] },
});
const renders = (
  value: CompanionQuery<PreviewCompanionThreadSelectionResponse> | null,
  companion = state,
) =>
  nativeCompanionRendering({
    environmentId,
    primaryEnvironmentId: environmentId,
    snapshot,
    binding: value,
    companion,
  });
describe("immutable companion bindings", () => {
  it("does not mount headless fallbacks through direct inventory consumers", () => {
    for (const query of [{ status: "unsupported" as const }, binding(null), binding("mini")]) {
      expect(
        nativeCompanionRendering({
          environmentId,
          primaryEnvironmentId: environmentId,
          snapshot: { ...snapshot, headless: true },
          binding: query,
          companion: state,
        }),
      ).toBe(false);
    }
  });
  it("waits on unresolved/error endpoints but preserves explicit older-server 404", () => {
    expect(renders(null)).toBe(false);
    expect(renders({ status: "unavailable" })).toBe(false);
    expect(renders({ status: "unsupported" })).toBe(true);
    expect(renders(binding(null))).toBe(true);
  });
  it("requires this host's active exact assignment before native mounting", () => {
    expect(renders(binding("another-mini"))).toBe(false);
    expect(renders(binding("mini"))).toBe(true);
    expect(renders(binding("mini"), { ...state, assignments: [] })).toBe(false);
    expect(renders(binding("mini"), { ...state, status: "reconnecting" })).toBe(false);
    expect(renders(binding("mini"), { ...state, connectionGeneration: null })).toBe(false);
  });
  it("does not transfer a bound tab when new-tab selection changes", () => {
    expect(
      renders({
        status: "ready",
        value: {
          selection: { _tag: "server" },
          effective: { _tag: "server" },
          tabs: [{ tabId: "tab", hostId: "another-mini" }],
        },
      }),
    ).toBe(false);
  });
  it("mounts one guest for overlapping route and assignment inventories", () => {
    const ordinary = {
      threadRef: { environmentId, threadId },
      snapshot,
      runtimeTabId: "runtime-tab",
      pictureInPicture: false,
      zoomFactor: 1,
    };
    const merged = mergeCompanionSessions(
      [ordinary],
      [{ ...ordinary, snapshot: { ...snapshot, zoomFactor: 2 } }],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.companion).toBe(true);
    expect(merged[0]?.snapshot.zoomFactor).toBe(2);
  });
});

const sessionSnapshot = {
  threadId: "thread",
  tabId: "tab",
  runtime: "server" as const,
  navStatus: { _tag: "Idle" as const },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-08T00:00:00Z",
};
const list: PreviewListResult = { serverEpoch: "epoch", revision: 10, sessions: [sessionSnapshot] };
const closed: PreviewEvent = {
  type: "closed",
  threadId: "thread",
  tabId: "tab",
  serverEpoch: "epoch",
  revision: 11,
  createdAt: sessionSnapshot.updatedAt,
};
describe("assigned session inventory ordering", () => {
  it("rejects stale events and requires a new list after a changed server epoch", () => {
    expect(applyCompanionSessionEvent(list, { ...closed, revision: 9 })).toBe(list);
    expect(applyCompanionSessionEvent(list, { ...closed, serverEpoch: "new-epoch" })).toBeNull();
    expect(applyCompanionSessionEvent(null, closed)).toBeNull();
  });
  it("removes closed sessions and follows authoritative navigation snapshots", () => {
    expect(applyCompanionSessionEvent(list, closed)?.sessions).toEqual([]);
    const next = {
      ...sessionSnapshot,
      navStatus: { _tag: "Success" as const, url: "https://fixture.test", title: "Next" },
    };
    expect(
      applyCompanionSessionEvent(list, { ...closed, type: "navigated", snapshot: next })?.sessions,
    ).toEqual([next]);
  });
});

// The desktop's port-forward locality probe dials an environment's tunnel route, so it must give up.
describe("port-forward locality probe retries", () => {
  class ProbeError {
    readonly _tag = "ProbeError";
    constructor(readonly cause: unknown) {}
  }

  // Electron flattens a main-process failure into the message the renderer's promise rejects with.
  const flattened = (tag: string) =>
    new Error(`Error invoking remote method 'desktop:port-forward-shares-loopback': ${tag}: text`);

  /** A probe that fails with `causes` in turn, then answers `true`. */
  const scriptedProbe = (causes: ReadonlyArray<unknown>) => {
    let calls = 0;
    const probe = Effect.suspend(() => {
      const cause = causes[calls++];
      return cause === undefined ? Effect.succeed(true) : Effect.fail(new ProbeError(cause));
    });
    return { probe, calls: () => calls };
  };

  effectIt.effect(
    "stops probing an environment that never answers after a bounded number of tries",
    () =>
      Effect.gen(function* () {
        const { probe, calls } = scriptedProbe(
          Array.from({ length: 1000 }, () => flattened("LoopbackTunnelUnavailableError")),
        );
        const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 hour");
        expect(calls()).toBe(1 + LOCALITY_PROBE_RETRIES);
        // Settled already: joining needs no more time to pass.
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
      }),
  );

  effectIt.effect("stops at once when the environment's tunnel route turns the probe away", () =>
    Effect.gen(function* () {
      const { probe, calls } = scriptedProbe([flattened("LoopbackTunnelRouteRejectedError")]);
      const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 hour");
      expect(calls()).toBe(1);
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    }),
  );

  effectIt.effect("rides out a brief reconnect race", () =>
    Effect.gen(function* () {
      const { probe, calls } = scriptedProbe([
        flattened("LoopbackTunnelUnavailableError"),
        new Error("connection reset"),
      ]);
      const fiber = yield* retryLocalityProbe(probe).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(fiber)).toBe(true);
      expect(calls()).toBe(3);
    }),
  );
});
