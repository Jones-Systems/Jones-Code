/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStatus, HostStatusSnapshot } from "@t3tools/contracts/hostStatus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type HostStatusCache,
  fetchHostStatus,
  hostStatusMetrics,
  observeHostStatus,
} from "./hostStatus";
import type * as EffectTypes from "effect/Effect";
import type {
  EnvironmentRegistry as RegistryTypes,
  EnvironmentSupervisor as SupervisorTypes,
} from "@t3tools/client-runtime/connection";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";

const harness = vi.hoisted(() => ({
  prepared: new Map<string, PreparedConnection>(),
  selected: [] as string[],
  stallRun: false,
}));

vi.mock("./connection/runtime", async () => {
  const { EnvironmentRegistry, EnvironmentSupervisor } =
    await import("@t3tools/client-runtime/connection");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const SubscriptionRef = await import("effect/SubscriptionRef");
  const { Atom } = await import("effect/reactivity");
  const { layerRemoteHttpClient } = await import("@t3tools/client-runtime/rpc");
  const registry = {
    run: <A, E, R>(environmentId: EnvironmentId, effect: EffectTypes.Effect<A, E, R>) =>
      Effect.gen(function* () {
        harness.selected.push(environmentId);
        if (harness.stallRun) {
          return yield* Effect.never;
        }
        const prepared = yield* SubscriptionRef.make(
          Option.fromNullishOr(harness.prepared.get(environmentId)),
        );
        return yield* effect.pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
            prepared,
          } as unknown as SupervisorTypes.EnvironmentSupervisor["Service"]),
        );
      }),
  } as unknown as RegistryTypes.EnvironmentRegistry["Service"];
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry).pipe(
        Layer.provideMerge(layerRemoteHttpClient((...args) => globalThis.fetch(...args))),
      ),
    ),
  };
});

const selectedEnvironment = EnvironmentId.make("remote-selected");

it.each([
  [
    "stale",
    "collector_disconnected",
    "Host status collector is disconnected",
    "Check the collector connection to the Netdata parent",
  ],
  [
    "stale",
    "sample_expired",
    "Host status sample has expired",
    "Wait for a recent collector sample",
  ],
  [
    "upstream_unavailable",
    "upstream_failure",
    "Host status source unavailable",
    "Check the host status source connection",
  ],
] as const)(
  "explains %s / %s with a bounded recovery hint",
  (reason, diagnostic, explanation, recovery) => {
    const metrics = hostStatusMetrics({ id: "vps", status: "unavailable", reason, diagnostic });
    expect(metrics.tooltipLines).toEqual([
      explanation,
      recovery,
      "Retries every 10 seconds while visible",
    ]);
    expect(metrics.detail).toBe(metrics.tooltipLines.join(". "));
    expect(metrics.cpu).toBe("—");
  },
);

it("keeps legacy and mismatched diagnostics on the generic reason", () => {
  expect(
    hostStatusMetrics({ id: "vps", status: "unavailable", reason: "stale" }).tooltipLines,
  ).toEqual(["Host status sample is stale"]);
  expect(
    hostStatusMetrics({
      id: "vps",
      status: "unavailable",
      reason: "not_configured",
      diagnostic: "collector_disconnected",
    }).tooltipLines,
  ).toEqual(["Not configured"]);
});

function prepare(base = "https://app.example", token: string | null = null) {
  harness.prepared.set(selectedEnvironment, {
    environmentId: selectedEnvironment,
    label: "Synthetic selected server",
    httpBaseUrl: base,
    socketUrl: `${base.replace(/^http/, "ws")}/ws`,
    httpAuthorization: token ? { _tag: "Bearer", token } : null,
    target: token
      ? new BearerConnectionTarget({
          environmentId: selectedEnvironment,
          label: "Synthetic",
          connectionId: "fixture",
        })
      : new PrimaryConnectionTarget({
          environmentId: selectedEnvironment,
          label: "Synthetic",
          httpBaseUrl: base,
          wsBaseUrl: `${base.replace(/^http/, "ws")}/ws`,
        }),
  });
}

const gib = 1024 ** 3;
const available = {
  id: "vps",
  status: "available",
  cpuUsagePercent: 23,
  logicalCpuCount: 4,
  occupiedMemoryBytes: 12 * gib,
  totalMemoryBytes: 16 * gib,
  availableMemoryBytes: 4 * gib,
  sampledAt: "2026-09-29T12:00:00.000Z",
} satisfies Extract<HostStatus, { status: "available" }>;
const snapshot: HostStatusSnapshot = { hosts: [available] };

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  set(value: DocumentVisibilityState) {
    this.visibilityState = value;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(available.sampledAt));
});

afterEach(() => {
  harness.prepared.clear();
  harness.selected.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("host status metrics", () => {
  it("shows whole-number total CPU percentage and available RAM in GB", () => {
    const metrics = hostStatusMetrics(available);
    expect(metrics).toMatchObject({
      cpu: "23%",
      ram: "4 GB",
      cpuHealth: "healthy",
      ramHealth: "warning",
      storageHealth: "unavailable",
      health: "warning",
    });
    expect(metrics.detail).toContain("CPU 23% of total cores");
    expect(metrics.detail).toContain("RAM 4 GB available of 16 GB");
    expect(hostStatusMetrics({ ...available, logicalCpuCount: 128 }).cpu).toBe("23%");
  });
  it("switches the pill to overloaded demand above 100% and shows demand and Linux CPU wait in the tooltip", () => {
    const calm = hostStatusMetrics({
      ...available,
      id: "mini",
      cpuUsagePercent: 28,
      cpuDemandPercent: 22.4,
      logicalCpuCount: 12,
      availableMemoryBytes: 16 * gib,
      swapIoBytesPerSecond: 0.1 * 1024 ** 2,
    });
    expect(calm).toMatchObject({ cpu: "28%", cpuHealth: "healthy", health: "healthy" });
    expect(calm.tooltipLines[0]).toBe("CPU 28% busy · 22% demand (12 cores)");
    expect(calm.tooltipLines.some((line) => line.startsWith("CPU wait"))).toBe(false);

    // Demand rounding to 100% does not switch the pill or render +0% over.
    const boundary = hostStatusMetrics({
      ...available,
      cpuUsagePercent: 60,
      cpuDemandPercent: 100.4,
      logicalCpuCount: 16,
      availableMemoryBytes: 16 * gib,
    });
    expect(boundary).toMatchObject({ cpu: "60%", cpuHealth: "healthy", health: "healthy" });
    expect(boundary.tooltipLines[0]).toBe("CPU 60% busy · 100% demand (16 cores)");

    // Demand rounding to 101%+ flips the pill to demand% and raises health to warning.
    const overloadedLinux = hostStatusMetrics({
      ...available,
      id: "vps",
      cpuUsagePercent: 100,
      cpuDemandPercent: 140.2,
      cpuWaitPercent: 44,
      logicalCpuCount: 16,
      availableMemoryBytes: 16 * gib,
    });
    expect(overloadedLinux).toMatchObject({
      cpu: "140%",
      cpuHealth: "warning",
      ramHealth: "healthy",
      health: "warning",
    });
    expect(overloadedLinux.tooltipLines.slice(0, 2)).toEqual([
      "CPU 100% busy · 140% demand (+40% over 16 cores)",
      "CPU wait 4.4s / 10s (44%)",
    ]);

    const overloadedMac = hostStatusMetrics({
      ...available,
      id: "mini",
      cpuUsagePercent: 72,
      cpuDemandPercent: 140,
      logicalCpuCount: 12,
      availableMemoryBytes: 16 * gib,
      swapIoBytesPerSecond: 0,
    });
    expect(overloadedMac).toMatchObject({
      cpu: "140%",
      cpuHealth: "warning",
      ramHealth: "healthy",
      health: "warning",
    });
    expect(overloadedMac.tooltipLines[0]).toBe("CPU 72% busy · 140% demand (+40% over 12 cores)");
    expect(overloadedMac.tooltipLines.some((line) => line.startsWith("CPU wait"))).toBe(false);

    const singleCore = hostStatusMetrics({
      ...available,
      cpuUsagePercent: 50,
      cpuDemandPercent: 100.6,
      cpuWaitPercent: 0,
      logicalCpuCount: 1,
      availableMemoryBytes: 16 * gib,
    });
    expect(singleCore.cpu).toBe("101%");
    expect(singleCore.tooltipLines.slice(0, 2)).toEqual([
      "CPU 50% busy · 101% demand (+1% over 1 core)",
      "CPU wait 0.0s / 10s (0%)",
    ]);
  });
  it.each([
    [99, undefined, "99%", "healthy"],
    [100, undefined, "100%", "healthy"],
    [100, 100.4, "100%", "healthy"],
    [100, 100.5, "101%", "warning"],
    [100, 101, "101%", "warning"],
    [100, 150, "150%", "warning"],
    [100, 150.4, "150%", "warning"],
    [100, 150.5, "151%", "elevated"],
    [100, 151, "151%", "elevated"],
    [100, 157, "157%", "elevated"],
    [100, 200, "200%", "elevated"],
    [100, 200.4, "200%", "elevated"],
    [100, 200.5, "201%", "critical"],
    [100, 201, "201%", "critical"],
  ] as const)(
    "colors CPU from the shown number with %s%% busy and %s demand",
    (busy, demand, cpu, health) => {
      expect(
        hostStatusMetrics({
          ...available,
          cpuUsagePercent: busy,
          ...(demand === undefined ? {} : { cpuDemandPercent: demand }),
          availableMemoryBytes: 16 * gib,
        }),
      ).toMatchObject({ cpu, cpuHealth: health, ramHealth: "healthy", health });
    },
  );
  it.each([
    [0, "healthy"],
    [49.9, "healthy"],
    [50, "healthy"],
    [65, "healthy"],
    [65.1, "warning"],
    [75, "warning"],
    [75.1, "elevated"],
    [90, "elevated"],
    [90.1, "critical"],
    [100, "critical"],
  ] as const)("colors RAM from unrounded utilization %s", (percent, health) => {
    expect(
      hostStatusMetrics({
        ...available,
        cpuUsagePercent: 0,
        totalMemoryBytes: 1000,
        availableMemoryBytes: Math.round(1000 * (1 - percent / 100)),
      }),
    ).toMatchObject({ cpuHealth: "healthy", ramHealth: health, health });
  });
  it("rounds displayed values without confusing zero or unavailable RAM", () => {
    expect(
      hostStatusMetrics({ ...available, cpuUsagePercent: 0, availableMemoryBytes: 0 }),
    ).toMatchObject({ cpu: "0%", ram: "0 GB", ramHealth: "critical", health: "critical" });
    expect(
      hostStatusMetrics({
        ...available,
        cpuUsagePercent: 23.76,
        availableMemoryBytes: 12.76 * gib,
      }),
    ).toMatchObject({ cpu: "24%", ram: "13 GB" });
    const { availableMemoryBytes: _memory, ...olderSample } = available;
    expect(hostStatusMetrics(olderSample)).toMatchObject({
      cpu: "23%",
      ram: "—",
      ramHealth: "unavailable",
    });
    expect(hostStatusMetrics(undefined)).toMatchObject({
      cpu: "—",
      ram: "—",
      cpuHealth: "unavailable",
      ramHealth: "unavailable",
      storageHealth: "unavailable",
      health: "unavailable",
    });
  });
  describe.each(["mini", "home"] as const)("%s swap I/O", (id) => {
    const mac = { ...available, id, availableMemoryBytes: 0, swapIoBytesPerSecond: 0 };

    it("shows combined swap even when available RAM is low", () => {
      expect(hostStatusMetrics(mac)).toMatchObject({
        ram: "0.0 MB/s",
        ramHealth: "healthy",
        health: "healthy",
      });
      expect(hostStatusMetrics(mac).tooltipLines).toContain("RAM 0 GB available of 16 GB");
      expect(hostStatusMetrics(mac).tooltipLines).toContain("Swap I/O 0.0 MB/s");
      expect(hostStatusMetrics({ ...mac, cpuDemandPercent: 250 })).toMatchObject({
        cpuHealth: "critical",
        ramHealth: "healthy",
        health: "critical",
      });
      const { swapIoBytesPerSecond: _swap, ...olderMac } = mac;
      expect(hostStatusMetrics(olderMac)).toMatchObject({
        ram: "—",
        ramHealth: "unavailable",
        health: "healthy",
      });
      expect(hostStatusMetrics(olderMac).detail).toContain("Swap I/O unavailable");
    });

    it.each([
      [0, "0.0", "healthy"],
      [100, "100.0", "healthy"],
      [100.04, "100.0", "healthy"],
      [100.05, "100.1", "warning"],
      [100.1, "100.1", "warning"],
      [200, "200.0", "warning"],
      [200.04, "200.0", "warning"],
      [200.05, "200.1", "elevated"],
      [200.1, "200.1", "elevated"],
      [300, "300.0", "elevated"],
      [300.04, "300.0", "elevated"],
      [300.05, "300.1", "critical"],
      [300.1, "300.1", "critical"],
      [350, "350.0", "critical"],
    ] as const)("colors %s MB/s from the displayed reading", (swapMB, shownSwapMB, health) => {
      const metrics = hostStatusMetrics({
        ...mac,
        swapIoBytesPerSecond: Math.round(swapMB * 1024 ** 2),
      });
      const reading = `${shownSwapMB} MB/s`;
      expect(metrics).toMatchObject({ ram: reading, ramHealth: health, health });
      expect(metrics.tooltipLines).toContain(`Swap I/O ${reading}`);
    });
  });
  it.each(["vps", "test", "mini"] as const)(
    "colors %s yellow below 5%% free storage and red below 3%% free storage",
    (id) => {
      const base = {
        ...available,
        id,
        cpuUsagePercent: 10,
        availableMemoryBytes: 16 * gib,
        swapIoBytesPerSecond: 0,
        totalStorageBytes: 1_000 * gib,
      };
      expect(hostStatusMetrics({ ...base, availableStorageBytes: 50 * gib })).toMatchObject({
        storageHealth: "healthy",
        health: "healthy",
      });
      expect(hostStatusMetrics({ ...base, availableStorageBytes: 49.9 * gib })).toMatchObject({
        storageHealth: "warning",
        cpuHealth: "healthy",
        ramHealth: "healthy",
        health: "warning",
      });
      expect(hostStatusMetrics({ ...base, availableStorageBytes: 30 * gib })).toMatchObject({
        storageHealth: "warning",
        health: "warning",
      });
      expect(hostStatusMetrics({ ...base, availableStorageBytes: 29.9 * gib })).toMatchObject({
        storageHealth: "critical",
        cpuHealth: "healthy",
        ramHealth: "healthy",
        health: "critical",
      });
      expect(hostStatusMetrics({ ...base, availableStorageBytes: 0 })).toMatchObject({
        storageHealth: "critical",
        health: "critical",
      });
      // Critical CPU is not downgraded by warning storage, and critical storage raises warning CPU.
      expect(
        hostStatusMetrics({ ...base, cpuDemandPercent: 250, availableStorageBytes: 40 * gib }),
      ).toMatchObject({
        cpuHealth: "critical",
        storageHealth: "warning",
        health: "critical",
      });
      expect(
        hostStatusMetrics({ ...base, cpuDemandPercent: 150, availableStorageBytes: 20 * gib }),
      ).toMatchObject({
        cpuHealth: "warning",
        storageHealth: "critical",
        health: "critical",
      });
    },
  );
  it("colors laptop yellow below 3.5% free storage and red below 2% free storage", () => {
    const base = {
      ...available,
      id: "home" as const,
      cpuUsagePercent: 10,
      availableMemoryBytes: 16 * gib,
      swapIoBytesPerSecond: 0,
      totalStorageBytes: 1_000 * gib,
    };
    expect(hostStatusMetrics({ ...base, availableStorageBytes: 35 * gib })).toMatchObject({
      storageHealth: "healthy",
      health: "healthy",
    });
    expect(hostStatusMetrics({ ...base, availableStorageBytes: 34.9 * gib })).toMatchObject({
      storageHealth: "warning",
      cpuHealth: "healthy",
      ramHealth: "healthy",
      health: "warning",
    });
    expect(hostStatusMetrics({ ...base, availableStorageBytes: 20 * gib })).toMatchObject({
      storageHealth: "warning",
      health: "warning",
    });
    expect(hostStatusMetrics({ ...base, availableStorageBytes: 19.9 * gib })).toMatchObject({
      storageHealth: "critical",
      cpuHealth: "healthy",
      ramHealth: "healthy",
      health: "critical",
    });
    expect(hostStatusMetrics({ ...base, availableStorageBytes: 0 })).toMatchObject({
      storageHealth: "critical",
      health: "critical",
    });
  });
  it.each(["vps", "test", "mini", "home"] as const)(
    "provides one concise line per metric on %s, with swap only on Macs",
    (id) => {
      const metrics = hostStatusMetrics({
        ...available,
        id,
        cpuUsagePercent: 18,
        availableMemoryBytes: 46 * gib,
        totalMemoryBytes: 64 * gib,
        swapIoBytesPerSecond: 0.3 * 1024 ** 2,
        availableStorageBytes: 220 * gib,
        totalStorageBytes: 500 * gib,
        storageMountPoint: "/",
      });
      expect(metrics.tooltipLines).toEqual([
        "CPU 18% of total cores",
        "RAM 46 GB available of 64 GB",
        ...(id === "mini" || id === "home" ? ["Swap I/O 0.3 MB/s"] : []),
        "Storage 220 GB free of 500 GB",
      ]);
      expect(metrics.detail).toBe(metrics.tooltipLines.join(". "));
    },
  );
  it("identifies a non-root filesystem and preserves zero and fractional capacities", () => {
    expect(
      hostStatusMetrics({
        ...available,
        availableStorageBytes: 0,
        totalStorageBytes: 500.5 * gib,
        storageMountPoint: "/srv/data",
      }).tooltipLines,
    ).toContain("Storage (/srv/data) 0 GB free of 500.5 GB");
  });
  it("keeps CPU available with missing optional readings from older servers", () => {
    const { availableMemoryBytes: _memory, ...olderSample } = available;
    expect(hostStatusMetrics(olderSample).tooltipLines).toEqual([
      "CPU 23% of total cores",
      "RAM unavailable",
      "Storage unavailable",
    ]);
    expect(hostStatusMetrics({ ...olderSample, id: "home" }).tooltipLines).toEqual([
      "CPU 23% of total cores",
      "RAM unavailable",
      "Swap I/O unavailable",
      "Storage unavailable",
    ]);
    expect(hostStatusMetrics({ ...available, availableStorageBytes: 0 }).tooltipLines).toContain(
      "Storage unavailable",
    );
    expect(
      hostStatusMetrics({ ...available, totalStorageBytes: 500 * gib }).tooltipLines,
    ).toContain("Storage unavailable");
  });
  it("hides values at the ninety-second client freshness boundary", () => {
    vi.advanceTimersByTime(89_999);
    expect(hostStatusMetrics(available).cpu).toBe("23%");
    vi.advanceTimersByTime(1);
    expect(hostStatusMetrics(available)).toMatchObject({
      cpu: "—",
      ram: "—",
      health: "unavailable",
      detail: "Host status sample is stale",
      tooltipLines: ["Host status sample is stale"],
    });
    expect(hostStatusMetrics({ id: "home", status: "unavailable", reason: "stale" }).health).toBe(
      "unavailable",
    );
  });
  it.each([
    [5_000, "23%"],
    [5_001, "—"],
  ] as const)("applies the gateway clock-skew boundary at %s ms ahead", (offset, cpu) => {
    const sampledAt = new Date(vi.getMockedSystemTime()!.getTime() + offset).toISOString();
    expect(hostStatusMetrics({ ...available, sampledAt }).cpu).toBe(cpu);
  });
});

describe("visible host-status polling", () => {
  it("polls every ten seconds, pauses hidden pages, and releases listeners/timer on cleanup", async () => {
    vi.useFakeTimers();
    const visibility = new Visibility();
    const request = vi.fn().mockResolvedValue(snapshot);
    const receive = vi.fn();
    const stop = observeHostStatus(visibility, receive, request);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith(snapshot);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(2);
    visibility.set("hidden");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).toHaveBeenCalledTimes(2);
    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(3);
    stop();
    expect(request.mock.calls[0]?.[0].aborted).toBe(true);
    receive.mockClear();
    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(receive).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not overlap requests or deliver a result after disposal", async () => {
    vi.useFakeTimers();
    const visibility = new Visibility();
    const receive = vi.fn();
    let resolve!: (value: HostStatusSnapshot) => void;
    const request = vi.fn(
      () =>
        new Promise<HostStatusSnapshot>((done) => {
          resolve = done;
        }),
    );
    const stop = observeHostStatus(visibility, receive, request);
    await vi.advanceTimersByTimeAsync(30_000);
    visibility.set("visible");
    expect(request).toHaveBeenCalledTimes(1);
    receive.mockClear();
    stop();
    resolve(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).not.toHaveBeenCalled();
  });
  it("retries failures with bounded backoff, reports source unavailability on expiry, and recovers", async () => {
    const hosts = (["vps", "test", "mini", "home"] as const).map((id) => ({ ...available, id }));
    const fullSnapshot: HostStatusSnapshot = { hosts };
    const cache: HostStatusCache = { snapshot: null, settledAt: -Infinity };
    const receive = vi.fn();
    let resolve!: (value: HostStatusSnapshot) => void;
    const request = vi
      .fn()
      .mockResolvedValueOnce(fullSnapshot)
      .mockRejectedValueOnce(new Error("offline-1"))
      .mockRejectedValueOnce(new Error("offline-2"))
      .mockRejectedValueOnce(new Error("offline-3"))
      .mockImplementation(
        () =>
          new Promise<HostStatusSnapshot>((done) => {
            resolve = done;
          }),
      );
    const stop = observeHostStatus(new Visibility(), receive, request, cache);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(receive).toHaveBeenLastCalledWith(fullSnapshot);
    expect(cache.snapshot).toEqual(fullSnapshot);
    expect(request).toHaveBeenCalledTimes(2);
    // First failure retries in 2s.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    // Second failure retries in 4s.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(4);
    // Third failure backs off to 10s, while keeping fresh readings visible until 90s.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(63_999);
    expect(receive).toHaveBeenLastCalledWith(fullSnapshot);
    await vi.advanceTimersByTimeAsync(1);
    const expired = {
      hosts: hosts.map(({ id }) => ({
        id,
        status: "unavailable",
        reason: "upstream_unavailable",
        diagnostic: "upstream_failure",
      })),
    };
    expect(receive).toHaveBeenLastCalledWith(expired);
    expect(cache.snapshot).toEqual(expired);
    const recovered = {
      hosts: hosts.map((host) => ({
        ...host,
        sampledAt: new Date(vi.getMockedSystemTime()!.getTime()).toISOString(),
      })),
    };
    resolve(recovered);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith(recovered);
    expect(cache.consecutiveFailures).toBe(0);
    expect(cache.lastRefreshFailed).toBe(false);
    // Recovery restores the normal 10s steady-state poll interval.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(request).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(6);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("refreshes immediately on focus or online after a failure without adding polls while fresh", async () => {
    const visibility = new Visibility();
    const wakeEvents = new EventTarget();
    const receive = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue(snapshot);
    const stop = observeHostStatus(visibility, receive, request, undefined, { wakeEvents });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    // Focus/online while fresh and within the 10s cadence does not trigger redundant requests.
    wakeEvents.dispatchEvent(new Event("focus"));
    wakeEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    // After a failure, focus or online recovers immediately instead of waiting for backoff.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(2);
    wakeEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(3);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("replaces a fresh host with an explicit unavailable response while preserving other hosts", async () => {
    const mini = { ...available, id: "mini" as const };
    const unavailableSnapshot: HostStatusSnapshot = {
      hosts: [{ id: "vps", status: "unavailable", reason: "upstream_unavailable" }, mini],
    };
    const receive = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ hosts: [available, mini] })
      .mockResolvedValue(unavailableSnapshot);
    const stop = observeHostStatus(new Visibility(), receive, request);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith({ hosts: [available, mini] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(receive).toHaveBeenLastCalledWith(unavailableSnapshot);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("source timestamp expiry", () => {
  it("expires a presented sample while the next refresh remains in flight", async () => {
    const receive = vi.fn();
    let resolve!: (value: HostStatusSnapshot) => void;
    const request = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockImplementation(
        () =>
          new Promise<HostStatusSnapshot>((done) => {
            resolve = done;
          }),
      );
    const stop = observeHostStatus(new Visibility(), receive, request);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(receive).toHaveBeenLastCalledWith(snapshot);
    await vi.advanceTimersByTimeAsync(1);
    expect(receive).toHaveBeenLastCalledWith({
      hosts: [{ id: "vps", status: "unavailable", reason: "stale" }],
    });
    expect(request).toHaveBeenCalledTimes(2);
    resolve(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).toHaveBeenLastCalledWith({
      hosts: [{ id: "vps", status: "unavailable", reason: "stale" }],
    });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires each host from its own source time and rejects already stale samples", async () => {
    const receive = vi.fn();
    const older = {
      ...available,
      sampledAt: new Date(vi.getMockedSystemTime()!.getTime() - 85_000).toISOString(),
    };
    const mini = { ...available, id: "mini" as const };
    const stop = observeHostStatus(
      new Visibility(),
      receive,
      vi.fn().mockResolvedValue({ hosts: [older, mini] }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(receive).toHaveBeenLastCalledWith({
      hosts: [{ id: "vps", status: "unavailable", reason: "stale" }, mini],
    });
    stop();
  });
});

describe("typed selected-environment gateway request", () => {
  beforeEach(() => {
    vi.useRealTimers();
    prepare();
  });
  it("requests the selected browser gateway endpoint with browser credentials", async () => {
    vi.stubGlobal("window", {
      location: { origin: "https://app.example", href: "https://app.example/" },
    });
    const fetch = vi.fn().mockResolvedValue(Response.json(snapshot));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchHostStatus(selectedEnvironment, new AbortController().signal)).toEqual(
      snapshot,
    );
    const request = new Request(fetch.mock.calls[0]?.[0], fetch.mock.calls[0]?.[1]);
    expect(request.url).toBe("https://app.example/api/host-status");
    expect(request.credentials).toBe("include");
  });
  it("rejects malformed responses rather than displaying healthy values", async () => {
    vi.stubGlobal("window", {
      location: { origin: "https://app.example", href: "https://app.example/" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ hosts: [{ ...available, cpuUsagePercent: -1 }] })),
    );
    await expect(
      fetchHostStatus(selectedEnvironment, new AbortController().signal),
    ).rejects.toThrow();
  });
  it("uses the desktop-managed serving environment and bearer without browser cookies", async () => {
    prepare("http://127.0.0.1:3773", "synthetic-desktop-token");
    const bearer = vi.fn().mockResolvedValue("synthetic-desktop-token");
    vi.stubGlobal("window", {
      location: { origin: "t3code://app", href: "t3code://app/" },
      desktopBridge: {
        getLocalEnvironmentBootstraps: () => [
          {
            id: "primary",
            label: "Fixture server",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          },
        ],
        getLocalEnvironmentBearerToken: bearer,
      },
    });
    const fetcher = vi.fn().mockResolvedValue(Response.json(snapshot));
    vi.stubGlobal("fetch", fetcher);
    expect(await fetchHostStatus(selectedEnvironment, new AbortController().signal)).toEqual(
      snapshot,
    );
    const request = new Request(fetcher.mock.calls[0]?.[0], fetcher.mock.calls[0]?.[1]);
    expect(request.url).toBe("http://127.0.0.1:3773/api/host-status");
    expect(request.credentials).toBe("same-origin");
    expect(request.headers.get("authorization")).toBe("Bearer synthetic-desktop-token");
    expect(bearer).not.toHaveBeenCalled();
  });
  it("routes a selected remote server even when the desktop local environment is disabled", async () => {
    prepare("https://selected-vps.example", "synthetic-remote-token");
    vi.stubGlobal("window", {
      location: { origin: "t3code://app", href: "t3code://app/" },
      desktopBridge: { getLocalEnvironmentEnabled: () => false },
    });
    const fetcher = vi.fn().mockResolvedValue(Response.json(snapshot));
    vi.stubGlobal("fetch", fetcher);
    expect(await fetchHostStatus(selectedEnvironment, new AbortController().signal)).toEqual(
      snapshot,
    );
    expect(harness.selected).toContain(selectedEnvironment);
    const request = new Request(fetcher.mock.calls[0]?.[0], fetcher.mock.calls[0]?.[1]);
    expect(request.url).toBe("https://selected-vps.example/api/host-status");
    expect(request.headers.get("authorization")).toBe("Bearer synthetic-remote-token");
    expect(request.credentials).toBe("same-origin");
  });
  it("does not substitute the renderer machine when the local desktop environment is disabled", async () => {
    harness.prepared.clear();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("window", {
      location: { origin: "t3code://app", href: "t3code://app/" },
      desktopBridge: { getLocalEnvironmentEnabled: () => false },
    });
    await expect(
      fetchHostStatus(selectedEnvironment, new AbortController().signal),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("aborts the selected environment HTTP request when its observer is disposed", async () => {
    prepare("https://selected-vps.example", "synthetic-remote-token");
    let requestSignal: AbortSignal | null | undefined;
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>((_input, init) => {
      requestSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const abort = new AbortController();
    const result = fetchHostStatus(selectedEnvironment, abort.signal);
    const rejected = expect(result).rejects.toThrow();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    abort.abort();
    await rejected;
    await vi.waitFor(() => expect(requestSignal?.aborted).toBe(true));
    finish(Response.json(snapshot));
  });
  it.each(
    [401, 403, 404, 500].flatMap((status) => [
      { status, token: null },
      { status, token: "synthetic-remote-token" },
    ]),
  )(
    "rejects HTTP $status with token $token as a failed gateway request",
    async ({ status, token }) => {
      prepare("https://remote.example", token);
      vi.stubGlobal("window", {
        location: { origin: "https://remote.example", href: "https://remote.example/" },
      });
      const fetcher = vi
        .fn()
        .mockResolvedValue(Response.json({ code: "synthetic-error" }, { status }));
      vi.stubGlobal("fetch", fetcher);
      await expect(
        fetchHostStatus(selectedEnvironment, new AbortController().signal),
      ).rejects.toThrow();
      const request = new Request(fetcher.mock.calls[0]?.[0], fetcher.mock.calls[0]?.[1]);
      expect(request.url).toBe("https://remote.example/api/host-status");
      expect(request.credentials).toBe(token ? "same-origin" : "include");
    },
  );
  it("hedges a hung gateway HTTP request after two seconds and aborts the stalled attempt", async () => {
    prepare("https://selected-vps.example", "synthetic-remote-token");
    let firstSignal: AbortSignal | null | undefined;
    const fetcher = vi.fn<typeof fetch>((_input, init) => {
      if (fetcher.mock.calls.length === 1) {
        firstSignal = init?.signal;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(Response.json(snapshot));
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await fetchHostStatus(selectedEnvironment, new AbortController().signal)).toEqual(
      snapshot,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(firstSignal?.aborted).toBe(true);
  });
  it("enforces an end-to-end deadline when registry execution stalls before HTTP", async () => {
    vi.useFakeTimers();
    harness.stallRun = true;
    try {
      const pending = fetchHostStatus(selectedEnvironment, new AbortController().signal);
      const rejection = expect(pending).rejects.toThrow("Host status request timed out.");
      await vi.advanceTimersByTimeAsync(12_000);
      await rejection;
    } finally {
      harness.stallRun = false;
      vi.useRealTimers();
    }
  });
});

describe("retained host-status cache", () => {
  it("seeds fresh values synchronously, preserves the due time, and expires during a pending refresh", async () => {
    const cache: HostStatusCache = { snapshot, settledAt: vi.getMockedSystemTime()!.getTime() };
    const receive = vi.fn();
    const request = vi.fn(() => new Promise<HostStatusSnapshot>(() => {}));
    await vi.advanceTimersByTimeAsync(1_000);
    const stop = observeHostStatus(new Visibility(), receive, request, cache);
    expect(receive).toHaveBeenLastCalledWith(snapshot);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(cache.snapshot?.hosts[0]).toEqual({ id: "vps", status: "unavailable", reason: "stale" });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a canceled late result without changing the retained sample or cadence", async () => {
    const cache: HostStatusCache = {
      snapshot,
      settledAt: vi.getMockedSystemTime()!.getTime() - 10_000,
    };
    const original = { ...cache };
    let resolve!: (value: HostStatusSnapshot) => void;
    const stop = observeHostStatus(
      new Visibility(),
      vi.fn(),
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      cache,
    );
    stop();
    resolve({ hosts: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(cache).toEqual(original);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains an in-flight result completed while hidden and waits until its next due time", async () => {
    const cache: HostStatusCache = { snapshot: null, settledAt: -Infinity };
    const visibility = new Visibility();
    let resolve!: (value: HostStatusSnapshot) => void;
    const request = vi.fn(
      () =>
        new Promise<HostStatusSnapshot>((done) => {
          resolve = done;
        }),
    );
    const stop = observeHostStatus(visibility, vi.fn(), request, cache);
    visibility.set("hidden");
    await vi.advanceTimersByTimeAsync(1_000);
    resolve(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache).toEqual({
      snapshot,
      settledAt: vi.getMockedSystemTime()!.getTime(),
      consecutiveFailures: 0,
      lastRefreshFailed: false,
    });
    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts retained samples five seconds ahead and expires from their original timestamp", async () => {
    const futureSnapshot: HostStatusSnapshot = {
      hosts: [
        {
          ...available,
          sampledAt: new Date(vi.getMockedSystemTime()!.getTime() + 5_000).toISOString(),
        },
      ],
    };
    const cache: HostStatusCache = {
      snapshot: futureSnapshot,
      settledAt: vi.getMockedSystemTime()!.getTime(),
    };
    const receive = vi.fn();
    const request = vi.fn();
    const visibility = new Visibility();
    visibility.set("hidden");
    const stop = observeHostStatus(visibility, receive, request, cache);
    expect(receive).toHaveBeenLastCalledWith(futureSnapshot);
    await vi.advanceTimersByTimeAsync(94_999);
    expect(receive).toHaveBeenLastCalledWith(futureSnapshot);
    await vi.advanceTimersByTimeAsync(1);
    expect(receive).toHaveBeenLastCalledWith({
      hosts: [{ id: "vps", status: "unavailable", reason: "stale" }],
    });
    expect(request).not.toHaveBeenCalled();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["invalid", "2026-09-29T12:00:05.001Z", "2026-09-29T11:58:30.000Z"])(
    "rejects a retained invalid, excessively future, or expired source timestamp: %s",
    (sampledAt) => {
      const cache: HostStatusCache = {
        snapshot: { hosts: [{ ...available, sampledAt }] },
        settledAt: vi.getMockedSystemTime()!.getTime(),
      };
      const receive = vi.fn();
      const stop = observeHostStatus(new Visibility(), receive, vi.fn(), cache);
      expect(receive).toHaveBeenLastCalledWith({
        hosts: [{ id: "vps", status: "unavailable", reason: "stale" }],
      });
      stop();
    },
  );
});
