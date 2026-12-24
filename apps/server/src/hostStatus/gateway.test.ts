import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { HostStatus } from "@t3tools/contracts/hostStatus";
import { hostStatusConfigFromEnv, readHostStatus } from "./gateway.ts";

const guid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const now = 1_800_000_000_000;
const nodes = {
  api: 2,
  nodes: [{ mg: guid, state: "reachable", hw: { cpus: "8", memory: "8589934592" } }],
};
const data = (dimension: string, value: unknown, units: string, timestamp = now / 1000) => ({
  api: 3,
  db: { last_entry: timestamp },
  view: { units },
  result: { labels: ["time", dimension], data: [[timestamp, value]] },
});
const cpu = (overrides: Record<string, unknown> = {}, timestamp = now / 1000) => {
  const values = {
    user: 5,
    nice: 1,
    system: 3,
    irq: 1,
    softirq: 2,
    guest: 3,
    guest_nice: 1,
    iowait: 10,
    steal: 4,
    ...overrides,
  };
  return {
    api: 3,
    db: { last_entry: timestamp },
    view: { units: "percentage" },
    result: {
      labels: ["time", ...Object.keys(values)],
      data: [[timestamp, ...Object.values(values)]],
    },
  };
};
const fixtureFetch = (
  cpuPayload: unknown = cpu(),
  memory: unknown = data("free", 4096.5, "MiB"),
  info: unknown = nodes,
) =>
  vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    return Response.json(
      url.pathname.endsWith("nodes")
        ? info
        : url.searchParams.get("contexts") === "system.cpu"
          ? cpuPayload
          : memory,
    );
  });
const config = { vps: { url: "https://netdata.example", token: "test-only-secret" } };
const swap = (input: unknown = 128, output: unknown = -128, timestamp = now / 1000) => ({
  api: 3,
  db: { last_entry: timestamp },
  view: { units: "KiB/s" },
  result: { labels: ["time", "in", "out"], data: [[timestamp, input, output]] },
});
const swapFetch = (payload: unknown = swap()) => {
  const fallback = fixtureFetch();
  return vi.fn<typeof fetch>(async (input, init) =>
    new URL(String(input)).searchParams.get("contexts") === "mem.swapio"
      ? Response.json(payload)
      : fallback(input, init),
  );
};
const macCpu = () => ({
  ...data("user", 10, "percentage"),
  result: { labels: ["time", "user", "nice", "system"], data: [[now / 1000, 10, 0, 10]] },
});
const disk = (
  mountPoint = "/",
  values: readonly unknown[] = [1.25, 10.75, 0.5],
  timestamp = now / 1000,
) => ({
  api: 3,
  db: { last_entry: timestamp },
  view: { units: "GiB" },
  detailed: {
    nodes: {
      [guid]: {
        contexts: {
          "disk.space": {
            instances: {
              "disk_space._": {
                labels: { mount_point: mountPoint },
                dimensions: Object.fromEntries(
                  ["avail", "used", "reserved_for_root"].map((name) => [
                    name,
                    { qr: 1, le: timestamp },
                  ]),
                ),
              },
            },
          },
        },
      },
    },
  },
  result: {
    labels: ["time", "avail", "used", "reserved for root"],
    data: [[timestamp, ...values]],
  },
});
const diskFetch = (payload: unknown = disk(), cpuPayload: unknown = cpu()) => {
  const fallback = fixtureFetch(cpuPayload);
  return vi.fn<typeof fetch>(async (input, init) =>
    new URL(String(input)).searchParams.get("contexts") === "disk.space"
      ? Response.json(payload)
      : fallback(input, init),
  );
};

afterEach(() => vi.useRealTimers());

describe("Netdata host status", () => {
  it("distinguishes disconnected collectors, expired samples, and upstream failures", async () => {
    const disconnected = fixtureFetch(cpu(), data("free", 4096.5, "MiB"), {
      ...nodes,
      nodes: [{ ...nodes.nodes[0], state: "unreachable" }],
    });
    const cases = [
      [disconnected, "stale", "collector_disconnected"],
      [fixtureFetch(cpu({}, now / 1000 - 31)), "stale", "sample_expired"],
      [
        vi.fn<typeof fetch>(async () => new Response(null, { status: 503 })),
        "upstream_unavailable",
        "upstream_failure",
      ],
    ] as const;
    for (const [fetcher, reason, diagnostic] of cases) {
      const host = (await readHostStatus(config, fetcher, () => now)).hosts[0];
      expect(host).toEqual({ id: "vps", status: "unavailable", reason, diagnostic });
      expect(JSON.stringify(host)).not.toMatch(/netdata\.example|test-only-secret|aaaaaaaa/);
    }
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it("keeps diagnostic metadata compatible with older and future peers", () => {
    const legacy = { id: "vps", status: "unavailable", reason: "stale" };
    const decode = Schema.decodeUnknownSync(HostStatus);
    expect(decode(legacy)).toEqual(legacy);
    expect(decode({ ...legacy, diagnostic: "collector_disconnected" })).toMatchObject({
      diagnostic: "collector_disconnected",
    });
    const future = decode({ ...legacy, diagnostic: "future_diagnostic" });
    expect(future.status).toBe("unavailable");
    if (future.status === "unavailable") expect(future.diagnostic).toBeUndefined();
    const oldUnavailable = Schema.Struct({
      id: Schema.Literal("vps"),
      status: Schema.Literal("unavailable"),
      reason: Schema.Literal("stale"),
    });
    expect(
      Schema.decodeUnknownSync(oldUnavailable)({ ...legacy, diagnostic: "sample_expired" }),
    ).toEqual(legacy);
  });

  it("decodes legacy hosts without storage and validates optional storage bytes and mount points", () => {
    const decode = Schema.decodeUnknownSync(HostStatus);
    const legacy = {
      id: "vps",
      status: "available",
      cpuUsagePercent: 16,
      logicalCpuCount: 8,
      occupiedMemoryBytes: 1024,
      totalMemoryBytes: 2048,
      sampledAt: "2027-01-15T08:00:00.000Z",
    };
    expect(decode(legacy)).toEqual(legacy);
    const storage = { availableStorageBytes: 0, totalStorageBytes: 1024, storageMountPoint: "/" };
    expect(decode({ ...legacy, ...storage })).toMatchObject(storage);
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
      expect(() => decode({ ...legacy, availableStorageBytes: value })).toThrow();
      expect(() => decode({ ...legacy, totalStorageBytes: value })).toThrow();
    }
    expect(() => decode({ ...legacy, totalStorageBytes: 0 })).toThrow();
    for (const storageMountPoint of ["", "relative", null])
      expect(() => decode({ ...legacy, storageMountPoint })).toThrow();
  });

  it("reports one exact root filesystem and includes reserved blocks in total capacity", async () => {
    const fetcher = diskFetch(disk("/", [1.25, 10.75, 0.5], now / 1000 - 4));
    const host = (await readHostStatus(config, fetcher, () => now)).hosts[0];
    expect(host).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      availableStorageBytes: 1.25 * 1024 ** 3,
      totalStorageBytes: 12.5 * 1024 ** 3,
      storageMountPoint: "/",
      sampledAt: "2027-01-15T08:00:00.000Z",
    });
    const queries = fetcher.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter((url) => url.searchParams.get("contexts") === "disk.space");
    expect(queries).toHaveLength(1);
    expect(Object.fromEntries(queries[0]!.searchParams)).toEqual({
      scope_nodes: guid,
      nodes: guid,
      scope_contexts: "disk.space",
      contexts: "disk.space",
      scope_labels: "mount_point:/",
      labels: "mount_point:/",
      dimensions: "*",
      after: "-5",
      points: "1",
      format: "json",
      options: "jsonwrap,details",
      group_by: "dimension",
    });
  });

  it("retains slow-interval storage samples up to 15 minutes old without aging host sampledAt", async () => {
    const slowStorage = disk("/", [654.2129, 1278.6233, 81.97106], now / 1000 - 342);
    const host = (await readHostStatus(config, diskFetch(slowStorage), () => now)).hosts[0];
    expect(host).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      storageMountPoint: "/",
      availableStorageBytes: Math.round(654.2129 * 1024 ** 3),
      totalStorageBytes: Math.round((654.2129 + 1278.6233 + 81.97106) * 1024 ** 3),
      sampledAt: "2027-01-15T08:00:00.000Z",
    });
  });

  it("accepts zero available storage without claiming a zero-sized filesystem", async () => {
    expect(
      (await readHostStatus(config, diskFetch(disk("/", [0, 10, 2])), () => now)).hosts[0],
    ).toMatchObject({ availableStorageBytes: 0, totalStorageBytes: 12 * 1024 ** 3 });
  });

  it("does not fabricate capacity when the Mac collector has no disk charts", async () => {
    const fetcher = diskFetch({}, macCpu());
    const host = (await readHostStatus({ mini: config.vps }, fetcher, () => now)).hosts[2];
    expect(host).toMatchObject({ status: "available", cpuUsagePercent: 20 });
    expect(host).not.toHaveProperty("availableStorageBytes");
    expect(host).not.toHaveProperty("totalStorageBytes");
    expect(host).not.toHaveProperty("storageMountPoint");
    expect(
      fetcher.mock.calls.filter(
        ([input]) => new URL(String(input)).searchParams.get("contexts") === "disk.space",
      ),
    ).toHaveLength(2);
  });

  it("isolates storage transport failures from required CPU and RAM", async () => {
    const fallback = fixtureFetch();
    const fetcher: typeof fetch = async (input, init) => {
      if (new URL(String(input)).searchParams.get("contexts") === "disk.space")
        throw new Error("collector unavailable");
      return fallback(input, init);
    };
    const host = (await readHostStatus(config, fetcher, () => now)).hosts[0];
    expect(host).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      occupiedMemoryBytes: 8589934592 - 4096.5 * 1024 ** 2,
    });
    expect(host).not.toHaveProperty("availableStorageBytes");
  });

  it("prefers the Mac Data volume and safely falls back only to its exact root chart", async () => {
    for (const hasData of [true, false]) {
      const fallback = fixtureFetch(macCpu());
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (url.searchParams.get("contexts") !== "disk.space") return fallback(input, init);
        const mount =
          url.searchParams.get("labels") === "mount_point:/System/Volumes/Data"
            ? "/System/Volumes/Data"
            : "/";
        return Response.json(mount === "/System/Volumes/Data" && !hasData ? {} : disk(mount));
      });
      expect(
        (await readHostStatus({ mini: config.vps }, fetcher, () => now)).hosts[2],
      ).toMatchObject({
        status: "available",
        storageMountPoint: hasData ? "/System/Volumes/Data" : "/",
        totalStorageBytes: 12.5 * 1024 ** 3,
      });
      expect(
        fetcher.mock.calls
          .map(([input]) => new URL(String(input)))
          .filter((url) => url.searchParams.get("contexts") === "disk.space")
          .map((url) => url.searchParams.get("labels")),
      ).toEqual(
        hasData
          ? ["mount_point:/System/Volumes/Data"]
          : ["mount_point:/System/Volumes/Data", "mount_point:/"],
      );
    }
  });

  it("uses explicit per-host mount configuration without falling back to another filesystem", async () => {
    const configured = hostStatusConfigFromEnv({
      T3CODE_NETDATA_URL: "https://netdata.example",
      T3CODE_NETDATA_VPS_NODE: guid,
      T3CODE_NETDATA_VPS_STORAGE_MOUNT_POINT: " /srv/data ",
    });
    expect(configured.vps).toMatchObject({ storageMountPoint: "/srv/data" });
    const fetcher = diskFetch(disk("/srv/data"));
    expect((await readHostStatus(configured, fetcher, () => now)).hosts[0]).toMatchObject({
      storageMountPoint: "/srv/data",
      totalStorageBytes: 12.5 * 1024 ** 3,
    });
    const mismatched = diskFetch(disk("/"));
    const host = (await readHostStatus(configured, mismatched, () => now)).hosts[0];
    expect(host).toMatchObject({ status: "available", cpuUsagePercent: 16 });
    expect(host).not.toHaveProperty("availableStorageBytes");
    expect(
      mismatched.mock.calls.filter(
        ([input]) => new URL(String(input)).searchParams.get("contexts") === "disk.space",
      ),
    ).toHaveLength(1);
  });

  it.each(["/*", "/|/srv", "/,other", "/!other", "relative"])(
    "does not turn a mount selector into a pattern: %s",
    async (storageMountPoint) => {
      const fetcher = diskFetch();
      const host = (
        await readHostStatus({ vps: { ...config.vps, storageMountPoint } }, fetcher, () => now)
      ).hosts[0];
      expect(host).toMatchObject({ status: "available" });
      expect(host).not.toHaveProperty("availableStorageBytes");
      expect(
        fetcher.mock.calls.some(
          ([input]) => new URL(String(input)).searchParams.get("contexts") === "disk.space",
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["missing", {}],
    ["null", null],
    ["wrong units", { ...disk(), view: { units: "GB" } }],
    ["wrong mount", disk("/srv/other")],
    ["null dimension", disk("/", [1, null, 0])],
    ["negative dimension", disk("/", [1, -1, 0])],
    ["missing reserved", disk("/", [1, 1])],
    ["zero total", disk("/", [0, 0, 0])],
    ["unsafe bytes", disk("/", [Number.MAX_SAFE_INTEGER, 1, 0])],
    ["overflow", disk("/", [Number.MAX_VALUE, Number.MAX_VALUE, 0])],
    ["stale bucket", disk("/", [1, 1, 0], now / 1000 - 901)],
    ["stale database", { ...disk(), db: { last_entry: now / 1000 - 901 } }],
    ["future", disk("/", [1, 1, 0], now / 1000 + 6)],
  ])("omits %s storage without losing CPU or aging its timestamp", async (_label, payload) => {
    const host = (await readHostStatus(config, diskFetch(payload), () => now)).hosts[0];
    expect(host).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      sampledAt: "2027-01-15T08:00:00.000Z",
    });
    for (const field of ["availableStorageBytes", "totalStorageBytes", "storageMountPoint"])
      expect(host).not.toHaveProperty(field);
  });

  it("rejects mixed nodes, multiple charts, unexpected dimensions, and stale individual storage sources", async () => {
    const otherGuid = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
    const node = disk().detailed.nodes[guid];
    const mixed = {
      ...disk(),
      detailed: { nodes: { [guid]: node, [otherGuid]: node } },
    };
    const wrongNode = {
      ...disk(),
      detailed: { nodes: { [otherGuid]: node } },
    };
    const multiple = disk();
    const instances = multiple.detailed.nodes[guid]!.contexts["disk.space"].instances;
    const stale = disk();
    stale.detailed.nodes[guid]!.contexts["disk.space"].instances[
      "disk_space._"
    ].dimensions.used!.le -= 901;
    const unexpected = disk();
    unexpected.detailed.nodes[guid]!.contexts["disk.space"].instances[
      "disk_space._"
    ].dimensions.extra = { qr: 1, le: now / 1000 };
    const multiplePayload = {
      ...multiple,
      detailed: {
        nodes: {
          [guid]: {
            contexts: {
              "disk.space": {
                instances: { ...instances, "disk_space._srv": instances["disk_space._"] },
              },
            },
          },
        },
      },
    };
    for (const payload of [mixed, wrongNode, multiplePayload, stale, unexpected]) {
      const host = (await readHostStatus(config, diskFetch(payload), () => now)).hosts[0];
      expect(host).toMatchObject({ status: "available", cpuUsagePercent: 16 });
      expect(host).not.toHaveProperty("availableStorageBytes");
    }
  });

  it("starts storage alongside RAM and retains CPU when optional storage exhausts the existing deadline", async () => {
    vi.useFakeTimers();
    const fallback = fixtureFetch();
    const started: string[] = [];
    let releaseMemory: ((response: Response) => void) | undefined;
    const fetcher = vi.fn<typeof fetch>((input, init) => {
      const context = new URL(String(input)).searchParams.get("contexts");
      if (context) started.push(context);
      if (context === "system.ram")
        return new Promise<Response>((resolve) => {
          releaseMemory = resolve;
        });
      if (context === "disk.space")
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      return fallback(input, init);
    });
    const result = readHostStatus(config, fetcher, () => now);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toContain("disk.space");
    expect(started).toContain("system.ram");
    expect(releaseMemory).toBeDefined();
    releaseMemory!(Response.json(data("free", 4096.5, "MiB")));
    await vi.advanceTimersByTimeAsync(3000);
    const host = (await result).hosts[0];
    expect(host).toMatchObject({ status: "available", cpuUsagePercent: 16 });
    expect(host).not.toHaveProperty("availableStorageBytes");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves legacy hosts and validates optional finite nonnegative swap bytes per second", () => {
    const decode = Schema.decodeUnknownSync(HostStatus);
    const host = {
      id: "mini",
      status: "available",
      cpuUsagePercent: 40,
      occupiedMemoryBytes: 1024,
      totalMemoryBytes: 2048,
      logicalCpuCount: 8,
      sampledAt: "2027-01-15T08:00:00.000Z",
    };
    expect(decode(host)).not.toHaveProperty("swapIoBytesPerSecond");
    for (const swapIoBytesPerSecond of [0, 0.5, 1024])
      expect(decode({ ...host, swapIoBytesPerSecond })).toMatchObject({ swapIoBytesPerSecond });
    for (const swapIoBytesPerSecond of [-1, NaN, Infinity, null, "0"])
      expect(() => decode({ ...host, swapIoBytesPerSecond })).toThrow();
  });

  it.each(["mini", "home"] as const)(
    "adds signed swap directions for %s using the exact selected node and ten-second average",
    async (id) => {
      const fetcher = swapFetch(swap(128, -128, now / 1000 - 4));
      const index = id === "mini" ? 2 : 3;
      const host = (
        await readHostStatus({ [id]: { ...config.vps, node: guid } }, fetcher, () => now)
      ).hosts[index];
      expect(host).toMatchObject({
        status: "available",
        cpuUsagePercent: 16,
        swapIoBytesPerSecond: 256 * 1024,
        sampledAt: "2027-01-15T07:59:56.000Z",
      });
      const queries = fetcher.mock.calls.map(([input]) => new URL(String(input)));
      const query = queries.filter((url) => url.searchParams.get("contexts") === "mem.swapio");
      expect(query).toHaveLength(1);
      expect(Object.fromEntries(query[0]!.searchParams)).toEqual({
        scope_nodes: guid,
        nodes: guid,
        contexts: "mem.swapio",
        dimensions: "*",
        after: "-10",
        points: "1",
        time_group: "average",
        format: "json",
        options: "jsonwrap",
        group_by: "dimension",
      });
    },
  );

  it.each([
    [0, 0],
    [0.125, -0.25],
    [8, 0],
    [0, -8],
  ])("accepts zero and fractional swap rates (%s in, %s out)", async (input, output) => {
    const host = (
      await readHostStatus({ mini: config.vps }, swapFetch(swap(input, output)), () => now)
    ).hosts[2];
    expect(host).toMatchObject({ swapIoBytesPerSecond: (input - output) * 1024 });
  });

  it.each([
    ["missing", { api: 3 }],
    ["null", null],
    ["null direction", swap(null, -1)],
    ["negative input", swap(-1, -1)],
    ["positive output", swap(1, 1)],
    ["nonfinite", swap(Infinity, -1)],
    ["overflow", swap(Number.MAX_VALUE, -Number.MAX_VALUE)],
    ["missing direction", data("in", 1, "KiB/s")],
    [
      "extra direction",
      {
        ...swap(),
        result: { labels: ["time", "in", "out", "other"], data: [[now / 1000, 1, -1, 0]] },
      },
    ],
    ["wrong units", { ...swap(), view: { units: "KiB" } }],
    ["stale bucket", swap(1, -1, now / 1000 - 31)],
    ["stale source", { ...swap(), db: { last_entry: now / 1000 - 31 } }],
  ])("omits %s swap without losing CPU or RAM or aging its timestamp", async (_label, payload) => {
    const host = (await readHostStatus({ mini: config.vps }, swapFetch(payload), () => now))
      .hosts[2];
    expect(host).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      occupiedMemoryBytes: 8589934592 - 4096.5 * 1024 ** 2,
      sampledAt: "2027-01-15T08:00:00.000Z",
    });
    expect(host).not.toHaveProperty("swapIoBytesPerSecond");
  });

  it("omits failed swap requests and never queries swap for Linux host slots", async () => {
    const fallback = fixtureFetch();
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).searchParams.get("contexts") === "mem.swapio")
        throw new Error("optional collector unavailable");
      return fallback(input, init);
    });
    const hosts = (
      await readHostStatus({ mini: config.vps, ...config, test: config.vps }, fetcher, () => now)
    ).hosts;
    expect(hosts.slice(0, 3).every((host) => host.status === "available")).toBe(true);
    expect(hosts[2]).not.toHaveProperty("swapIoBytesPerSecond");
    expect(
      fetcher.mock.calls.filter(
        ([input]) => new URL(String(input)).searchParams.get("contexts") === "mem.swapio",
      ),
    ).toHaveLength(1);
  });

  it("enforces CPU percentage bounds and the occupied RAM wire contract", () => {
    const decode = Schema.decodeUnknownSync(HostStatus);
    const host = {
      id: "vps",
      status: "available",
      cpuUsagePercent: 40,
      occupiedMemoryBytes: 1024,
      totalMemoryBytes: 2048,
      logicalCpuCount: 8,
      sampledAt: "2027-01-15T08:00:00.000Z",
    };
    for (const cpuUsagePercent of [0, 100])
      expect(decode({ ...host, cpuUsagePercent })).toMatchObject({ cpuUsagePercent });
    for (const cpuUsagePercent of [-1, 101, NaN, Infinity, null, "40"])
      expect(() => decode({ ...host, cpuUsagePercent })).toThrow();
    for (const occupiedMemoryBytes of [-1, 1.5, null])
      expect(() => decode({ ...host, occupiedMemoryBytes })).toThrow();
    const { cpuUsagePercent: _cpu, occupiedMemoryBytes: _ram, ...legacy } = host;
    expect(() => decode({ ...legacy, load1: 1, availableMemoryBytes: 1024 })).toThrow();
    for (const cpuDemandPercent of [0, 42.5, 140, 350])
      expect(decode({ ...host, cpuDemandPercent })).toMatchObject({ cpuDemandPercent });
    for (const cpuDemandPercent of [-1, NaN, Infinity, null, "140"])
      expect(() => decode({ ...host, cpuDemandPercent })).toThrow();
    for (const cpuWaitPercent of [0, 44.2, 100])
      expect(decode({ ...host, cpuWaitPercent })).toMatchObject({ cpuWaitPercent });
    for (const cpuWaitPercent of [-1, 100.1, NaN, Infinity, null, "44"])
      expect(() => decode({ ...host, cpuWaitPercent })).toThrow();
  });

  it("normalizes load1 demand above 100% on Linux and macOS and queries CPU PSI wait on Linux only", async () => {
    const linuxFallback = fixtureFetch();
    const linuxFetcher = vi.fn<typeof fetch>(async (input, init) => {
      const ctx = new URL(String(input)).searchParams.get("contexts");
      if (ctx === "system.load") return Response.json(data("load1", 11.2, "load", now / 1000 - 4));
      if (ctx === "system.cpu_some_pressure")
        return Response.json(data("some 10", 44, "percentage", now / 1000 - 4));
      return linuxFallback(input, init);
    });
    const linuxHost = (await readHostStatus(config, linuxFetcher, () => now)).hosts[0];
    expect(linuxHost).toMatchObject({
      status: "available",
      cpuUsagePercent: 16,
      cpuDemandPercent: 140,
      cpuWaitPercent: 44,
      sampledAt: "2027-01-15T08:00:00.000Z",
    });

    const macFallback = fixtureFetch(macCpu());
    const macFetcher = vi.fn<typeof fetch>(async (input, init) => {
      const ctx = new URL(String(input)).searchParams.get("contexts");
      if (ctx === "system.load") return Response.json(data("load1", 11.2, "load", now / 1000 - 4));
      return macFallback(input, init);
    });
    const macHost = (await readHostStatus({ mini: config.vps }, macFetcher, () => now)).hosts[2];
    expect(macHost).toMatchObject({
      status: "available",
      cpuUsagePercent: 20,
      cpuDemandPercent: 140,
    });
    expect(macHost).not.toHaveProperty("cpuWaitPercent");
    expect(
      macFetcher.mock.calls.filter(
        ([input]) =>
          new URL(String(input)).searchParams.get("contexts") === "system.cpu_some_pressure",
      ),
    ).toHaveLength(0);
  });

  it.each([
    ["wrong load units", data("load1", 4, "percentage"), data("some 10", 20, "percentage")],
    ["wrong load dimension", data("load5", 4, "load"), data("some 10", 20, "percentage")],
    ["stale load", data("load1", 4, "load", now / 1000 - 31), data("some 10", 20, "percentage")],
    ["negative load", data("load1", -1, "load"), data("some 10", 20, "percentage")],
    ["over-100 wait", data("load1", 4, "load"), data("some 10", 101, "percentage")],
    ["wrong wait units", data("load1", 4, "load"), data("some 10", 20, "ms")],
    ["stale wait", data("load1", 4, "load"), data("some 10", 20, "percentage", now / 1000 - 31)],
  ])(
    "omits invalid or stale optional demand/wait (%s) without losing CPU or RAM",
    async (label, loadPayload, waitPayload) => {
      const fallback = fixtureFetch();
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const ctx = new URL(String(input)).searchParams.get("contexts");
        if (ctx === "system.load") return Response.json(loadPayload);
        if (ctx === "system.cpu_some_pressure") return Response.json(waitPayload);
        return fallback(input, init);
      });
      const host = (await readHostStatus(config, fetcher, () => now)).hosts[0];
      expect(host).toMatchObject({
        status: "available",
        cpuUsagePercent: 16,
        sampledAt: "2027-01-15T08:00:00.000Z",
      });
      if (label.includes("load")) {
        expect(host).not.toHaveProperty("cpuDemandPercent");
        expect(host).toMatchObject({ cpuWaitPercent: 20 });
      } else {
        expect(host).toMatchObject({ cpuDemandPercent: 50 });
        expect(host).not.toHaveProperty("cpuWaitPercent");
      }
    },
  );

  it("reads available Linux RAM separately from free RAM and retains legacy occupied semantics", async () => {
    const fallback = fixtureFetch();
    const fetcher = vi.fn<typeof fetch>(async (input, init) =>
      new URL(String(input)).searchParams.get("contexts") === "mem.available"
        ? Response.json(data("avail", 6144.5, "MiB", now / 1000 - 4))
        : fallback(input, init),
    );
    expect((await readHostStatus(config, fetcher, () => now)).hosts[0]).toMatchObject({
      status: "available",
      availableMemoryBytes: 6144.5 * 1024 ** 2,
      occupiedMemoryBytes: 8589934592 - 4096.5 * 1024 ** 2,
      sampledAt: "2027-01-15T07:59:56.000Z",
    });
  });

  it("estimates Mac available RAM including speculative, inactive, and purgeable pages", async () => {
    const memory = data("free", 1024, "MiB");
    memory.result.labels.push(
      "speculative",
      "inactive",
      "purgeable",
      "active",
      "wired",
      "compressed",
    );
    memory.result.data[0]!.push(256, 2048, 512, 2048, 1024, 128);
    const macCpu = {
      ...cpu(),
      result: { labels: ["time", "user", "nice", "system"], data: [[now / 1000, 10, 0, 10]] },
    };
    expect(
      (await readHostStatus(config, fixtureFetch(macCpu, memory), () => now)).hosts[0],
    ).toMatchObject({
      status: "available",
      availableMemoryBytes: 3840 * 1024 ** 2,
      occupiedMemoryBytes: 7 * 1024 ** 3,
    });
  });

  it.each([data("avail", 0, "MiB"), data("avail", 8192, "MiB")])(
    "accepts zero and total available RAM",
    async (payload) => {
      const fallback = fixtureFetch();
      const fetcher: typeof fetch = async (input, init) =>
        new URL(String(input)).searchParams.get("contexts") === "mem.available"
          ? Response.json(payload)
          : fallback(input, init);
      expect((await readHostStatus(config, fetcher, () => now)).hosts[0]).toMatchObject({
        status: "available",
        availableMemoryBytes: Number(payload.result.data[0]![1]) * 1024 ** 2,
      });
    },
  );

  it.each([
    data("avail", null, "MiB"),
    data("avail", -1, "MiB"),
    data("avail", 8193, "MiB"),
    data("avail", 1, "MB"),
    data("free", 1, "MiB"),
    data("avail", 1, "MiB", now / 1000 - 31),
    { api: 3 },
  ])("keeps CPU usable without claiming unavailable or invalid available RAM", async (payload) => {
    const fallback = fixtureFetch();
    const fetcher: typeof fetch = async (input, init) =>
      new URL(String(input)).searchParams.get("contexts") === "mem.available"
        ? Response.json(payload)
        : fallback(input, init);
    const host = (await readHostStatus(config, fetcher, () => now)).hosts[0];
    expect(host).toMatchObject({ status: "available", cpuUsagePercent: 16 });
    expect(host).not.toHaveProperty("availableMemoryBytes");
  });

  it("always returns fixed ordered unavailable hosts when unconfigured without fetching", async () => {
    const fetcher = fixtureFetch();
    expect(await readHostStatus({}, fetcher)).toEqual({
      hosts: ["vps", "test", "mini", "home"].map((id) => ({
        id,
        status: "unavailable",
        reason: "not_configured",
      })),
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts the collector's canonical mg node identity", async () => {
    const info = {
      api: 2,
      nodes: [{ mg: guid, state: "reachable", hw: { cpus: "16", memory: "67429822464" } }],
    };
    const fetcher = fixtureFetch(undefined, undefined, info);
    const result = await readHostStatus({ vps: { ...config.vps, node: guid } }, fetcher, () => now);
    expect(result.hosts[0]).toMatchObject({
      status: "available",
      logicalCpuCount: 16,
      totalMemoryBytes: 67429822464,
    });
    for (const [input] of fetcher.mock.calls.slice(1)) {
      const url = new URL(String(input));
      expect(url.searchParams.get("scope_nodes")).toBe(guid);
      expect(url.searchParams.get("nodes")).toBe(guid);
    }
  });

  it("sums busy CPU once, excludes idle/wait/steal, converts free RAM, and reports source time", async () => {
    const fetcher = fixtureFetch(cpu({}, now / 1000 - 2));
    const result = await readHostStatus(config, fetcher, () => now);
    expect(result.hosts[0]).toEqual({
      id: "vps",
      status: "available",
      cpuUsagePercent: 16,
      logicalCpuCount: 8,
      occupiedMemoryBytes: 8589934592 - 4096.5 * 1024 * 1024,
      totalMemoryBytes: 8589934592,
      sampledAt: "2027-01-15T07:59:58.000Z",
    });
    const calls = fetcher.mock.calls;
    expect(calls).toHaveLength(7);
    for (const [input, init] of calls) {
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({ authorization: "Bearer test-only-secret" });
      const url = new URL(String(input));
      expect(url.origin).toBe("https://netdata.example");
      if (url.pathname.endsWith("data")) expect(url.searchParams.get("scope_nodes")).toBe(guid);
    }
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("netdata.example");
  });

  it.each([
    ["wrong units", { ...cpu(), view: { units: "load" } }],
    ["negative", cpu({ user: -1 })],
    ["null", cpu({ user: null })],
    ["string", cpu({ user: "1" })],
    ["over 100", cpu({ user: 101 })],
    ["busy sum over 100", cpu({ user: 99 })],
    ["wrong dimension", data("load5", 1, "%")],
    ["future", cpu({}, now / 1000 + 6)],
    ["bad schema", { api: 3 }],
  ])("rejects %s", async (_label, payload) => {
    expect((await readHostStatus(config, fixtureFetch(payload), () => now)).hosts[0]).toEqual({
      id: "vps",
      status: "unavailable",
      reason: "invalid_response",
    });
  });

  it("rejects stale source data even with a current query bucket", async () => {
    const payload = cpu();
    payload.db.last_entry -= 31;
    expect((await readHostStatus(config, fixtureFetch(payload), () => now)).hosts[0]).toMatchObject(
      { reason: "stale" },
    );
  });

  it("rejects missing or ambiguous CPU metadata and mismatched memory units", async () => {
    for (const info of [
      { nodes: [] },
      { nodes: [...nodes.nodes, ...nodes.nodes] },
      { nodes: [{ ...nodes.nodes[0], hw: { cpus: "0" } }] },
    ]) {
      expect(
        (await readHostStatus(config, fixtureFetch(undefined, undefined, info), () => now))
          .hosts[0],
      ).toMatchObject({ reason: "invalid_response" });
    }
    expect(
      (await readHostStatus(config, fixtureFetch(undefined, data("free", 1, "MB")), () => now))
        .hosts[0],
    ).toMatchObject({ reason: "invalid_response" });
  });

  it.each([undefined, "unknown", "0", "-1", "1.5", "8 GiB", "9007199254740992", 8589934592])(
    "rejects invalid total RAM metadata %s",
    async (memory) => {
      const info = { nodes: [{ ...nodes.nodes[0], hw: { cpus: "8", memory } }] };
      expect(
        (await readHostStatus(config, fixtureFetch(undefined, undefined, info), () => now))
          .hosts[0],
      ).toMatchObject({ reason: "invalid_response" });
    },
  );

  it("rejects free RAM above total and accepts their equality", async () => {
    expect(
      (await readHostStatus(config, fixtureFetch(undefined, data("free", 8193, "MiB")), () => now))
        .hosts[0],
    ).toMatchObject({ reason: "invalid_response" });
    expect(
      (await readHostStatus(config, fixtureFetch(undefined, data("free", 8192, "MiB")), () => now))
        .hosts[0],
    ).toMatchObject({
      status: "available",
      occupiedMemoryBytes: 0,
      totalMemoryBytes: 8589934592,
    });
  });

  it("takes total RAM from the selected node on a multi-node parent", async () => {
    const info = {
      nodes: [
        {
          ...nodes.nodes[0],
          mg: "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee",
          hw: { cpus: "2", memory: "1024" },
        },
        ...nodes.nodes,
      ],
    };
    const result = await readHostStatus(
      { vps: { ...config.vps, node: guid } },
      fixtureFetch(undefined, undefined, info),
      () => now,
    );
    expect(result.hosts[0]).toMatchObject({
      status: "available",
      logicalCpuCount: 8,
      totalMemoryBytes: 8589934592,
    });
  });

  it("reads mapped hosts from one collector with distinct node-scoped metrics", async () => {
    const testGuid = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
    const info = {
      api: 2,
      nodes: [
        ...nodes.nodes,
        { mg: testGuid, state: "reachable", hw: { cpus: "2", memory: "4294967296" } },
      ],
    };
    const shared = hostStatusConfigFromEnv({
      T3CODE_NETDATA_URL: "http://127.0.0.1:19999",
      T3CODE_NETDATA_VPS_NODE: guid,
      T3CODE_NETDATA_TEST_NODE: testGuid,
    });
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("nodes")) return Response.json(info);
      const selected = url.searchParams.get("nodes");
      const isCpu = url.searchParams.get("contexts") === "system.cpu";
      return Response.json(
        isCpu
          ? cpu(selected === guid ? {} : { user: 0, nice: 0, system: 0, irq: 0 })
          : data("free", selected === guid ? 4096 : 1024, "MiB"),
      );
    });
    const result = await readHostStatus(shared, fetcher, () => now);
    expect(result.hosts).toEqual([
      expect.objectContaining({
        id: "vps",
        status: "available",
        cpuUsagePercent: 16,
        logicalCpuCount: 8,
      }),
      expect.objectContaining({
        id: "test",
        status: "available",
        cpuUsagePercent: 6,
        logicalCpuCount: 2,
        occupiedMemoryBytes: 3221225472,
        totalMemoryBytes: 4294967296,
      }),
      { id: "mini", status: "unavailable", reason: "not_configured" },
      { id: "home", status: "unavailable", reason: "not_configured" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(14);
    const queries = fetcher.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter((url) => url.pathname.endsWith("data"));
    for (const selected of [guid, testGuid]) {
      const scoped = queries.filter((url) => url.searchParams.get("nodes") === selected);
      expect(scoped).toHaveLength(6);
      expect(scoped.map((url) => url.searchParams.get("contexts")).sort()).toEqual([
        "disk.space",
        "mem.available",
        "system.cpu",
        "system.cpu_some_pressure",
        "system.load",
        "system.ram",
      ]);
      for (const url of scoped) {
        expect(url.origin).toBe("http://127.0.0.1:19999");
        const context = url.searchParams.get("contexts");
        const storage = context === "disk.space";
        expect(Object.fromEntries(url.searchParams)).toEqual({
          scope_nodes: selected,
          nodes: selected,
          contexts: context,
          ...(storage
            ? {
                scope_contexts: "disk.space",
                scope_labels: "mount_point:/",
                labels: "mount_point:/",
              }
            : {}),
          dimensions:
            context === "mem.available"
              ? "avail"
              : context === "system.load"
                ? "load1"
                : context === "system.cpu_some_pressure"
                  ? "some 10"
                  : "*",
          after: "-5",
          points: "1",
          format: "json",
          options: storage ? "jsonwrap,details" : "jsonwrap",
          group_by: "dimension",
        });
      }
    }
    expect(JSON.stringify(result)).not.toContain(guid);
  });

  it("accepts the captured Netdata 2.11.0 Linux CPU shape", async () => {
    const payload = {
      api: 3,
      db: { last_entry: now / 1000 },
      view: { units: "percentage" },
      result: {
        labels: [
          "time",
          "guest_nice",
          "guest",
          "steal",
          "softirq",
          "irq",
          "user",
          "system",
          "nice",
          "iowait",
        ],
        data: [[now / 1000, 0, 0, 0.0690339, 0.501911, 0, 10.5347086, 8.0013066, 0, 0.2448231]],
      },
    };
    const result = (await readHostStatus(config, fixtureFetch(payload), () => now)).hosts[0];
    expect(result).toMatchObject({ status: "available" });
    if (result?.status === "available") expect(result.cpuUsagePercent).toBeCloseTo(19.0379262);
  });

  it("accepts optional idle but excludes it and validates every CPU value", async () => {
    expect(
      (await readHostStatus(config, fixtureFetch(cpu({ idle: 70 })), () => now)).hosts[0],
    ).toMatchObject({ cpuUsagePercent: 16 });
    for (const overrides of [{ idle: null }, { iowait: null }, { steal: 101 }]) {
      expect(
        (await readHostStatus(config, fixtureFetch(cpu(overrides)), () => now)).hosts[0],
      ).toMatchObject({ reason: "invalid_response" });
    }
  });

  it("accepts complete Mac CPU dimensions in any order without core normalization", async () => {
    const payload = {
      api: 3,
      db: { last_entry: now / 1000 },
      view: { units: "percentage" },
      result: { labels: ["time", "system", "nice", "user"], data: [[now / 1000, 15, 5, 20]] },
    };
    expect((await readHostStatus(config, fixtureFetch(payload), () => now)).hosts[0]).toMatchObject(
      { status: "available", cpuUsagePercent: 40 },
    );
  });

  it("rejects incomplete, duplicate, and unknown CPU dimensions", async () => {
    for (const labels of [
      ["user", "system", "idle"],
      ["user", "nice", "system", "idle", "irq"],
      ["user", "nice", "system", "idle", "user"],
      ["user", "nice", "system", "idle", "unexpected"],
    ]) {
      const payload = {
        api: 3,
        db: { last_entry: now / 1000 },
        view: { units: "percentage" },
        result: { labels: ["time", ...labels], data: [[now / 1000, ...labels.map(() => 1)]] },
      };
      expect(
        (await readHostStatus(config, fixtureFetch(payload), () => now)).hosts[0],
      ).toMatchObject({ reason: "invalid_response" });
    }
  });

  it("rejects missing, null, negative, or wrongly labeled free RAM", async () => {
    for (const payload of [
      data("free", null, "MiB"),
      data("free", -1, "MiB"),
      data("avail", 1, "MiB"),
      { api: 3 },
    ]) {
      expect(
        (await readHostStatus(config, fixtureFetch(undefined, payload), () => now)).hosts[0],
      ).toMatchObject({ reason: "invalid_response" });
    }
  });

  it("uses the oldest CPU/RAM bucket or database time and rejects either stale source", async () => {
    const memory = data("free", 4096, "MiB", now / 1000 - 3);
    memory.db.last_entry = now / 1000 - 4;
    expect(
      (await readHostStatus(config, fixtureFetch(cpu({}, now / 1000 - 2), memory), () => now))
        .hosts[0],
    ).toMatchObject({ sampledAt: "2027-01-15T07:59:56.000Z" });
    for (const payload of [
      data("free", 1, "MiB", now / 1000 - 31),
      { ...data("free", 1, "MiB"), db: { last_entry: now / 1000 - 31 } },
    ]) {
      expect(
        (await readHostStatus(config, fixtureFetch(undefined, payload), () => now)).hosts[0],
      ).toMatchObject({ reason: "stale" });
    }
    expect(
      (await readHostStatus(config, fixtureFetch(cpu({}, now / 1000 - 31)), () => now)).hosts[0],
    ).toMatchObject({ reason: "stale" });
  });

  it("leaves shared collector slots without an explicit node unconfigured", async () => {
    const shared = hostStatusConfigFromEnv({
      T3CODE_NETDATA_URL: "https://collector.example",
      T3CODE_NETDATA_TOKEN: "shared-test-token",
      T3CODE_NETDATA_VPS_NODE: " ",
      T3CODE_NETDATA_OTHER_NODE: guid,
    });
    expect(shared).toEqual({});
    const fetcher = fixtureFetch();
    expect((await readHostStatus(shared, fetcher, () => now)).hosts).toEqual(
      ["vps", "test", "mini", "home"].map((id) => ({
        id,
        status: "unavailable",
        reason: "not_configured",
      })),
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown node", { nodes: nodes.nodes }, "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee"],
    ["duplicate identity", { nodes: [...nodes.nodes, ...nodes.nodes] }, guid],
    ["unselected parent", { nodes: [...nodes.nodes, ...nodes.nodes] }, undefined],
    [
      "conflicting identity aliases",
      { nodes: [{ ...nodes.nodes[0], machine_guid: "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee" }] },
      guid,
    ],
    ["malformed canonical identity", { nodes: [{ ...nodes.nodes[0], mg: "invalid" }] }, guid],
  ])("rejects %s without requesting metrics", async (_label, info, node) => {
    const fetcher = fixtureFetch(undefined, undefined, info);
    expect(
      (
        await readHostStatus(
          { vps: { ...config.vps, ...(node ? { node } : {}) } },
          fetcher,
          () => now,
        )
      ).hosts[0],
    ).toEqual({ id: "vps", status: "unavailable", reason: "invalid_response" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("accepts a legacy machine_guid and matching aliases without a node selector", async () => {
    for (const identity of [{ machine_guid: guid }, { mg: guid, machine_guid: guid }]) {
      const info = {
        nodes: [{ ...identity, state: "reachable", hw: { cpus: "8", memory: "8589934592" } }],
      };
      expect(
        (await readHostStatus(config, fixtureFetch(undefined, undefined, info), () => now))
          .hosts[0],
      ).toMatchObject({ status: "available", logicalCpuCount: 8 });
    }
  });

  it("binds shared and per-host tokens to their configured endpoints", async () => {
    const shared = hostStatusConfigFromEnv({
      T3CODE_NETDATA_URL: "https://collector.example",
      T3CODE_NETDATA_TOKEN: "shared-test-token",
      T3CODE_NETDATA_VPS_NODE: guid,
      T3CODE_NETDATA_TEST_URL: "https://override.example",
      T3CODE_NETDATA_MINI_NODE: guid,
      T3CODE_NETDATA_MINI_TOKEN: "mini-test-token",
      T3CODE_NETDATA_HOME_URL: "https://home.example",
      T3CODE_NETDATA_HOME_TOKEN: "home-test-token",
    });
    const fetcher = fixtureFetch();
    const result = await readHostStatus(shared, fetcher, () => now);
    expect(result.hosts.every((host) => host.status === "available")).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(30);
    const credentials = fetcher.mock.calls.map(([input, init]) => ({
      origin: new URL(String(input)).origin,
      authorization: new Headers(init?.headers).get("authorization"),
    }));
    expect(credentials.filter(({ origin }) => origin === "https://override.example")).toEqual(
      Array.from({ length: 7 }, () => ({
        origin: "https://override.example",
        authorization: null,
      })),
    );
    for (const authorization of ["Bearer shared-test-token", "Bearer mini-test-token"]) {
      expect(credentials.filter((call) => call.authorization === authorization)).toEqual(
        Array.from({ length: authorization === "Bearer mini-test-token" ? 8 : 7 }, () => ({
          origin: "https://collector.example",
          authorization,
        })),
      );
    }
    expect(credentials.filter(({ origin }) => origin === "https://home.example")).toEqual(
      Array.from({ length: 8 }, () => ({
        origin: "https://home.example",
        authorization: "Bearer home-test-token",
      })),
    );
    expect(JSON.stringify(result)).not.toContain("token");
    expect(JSON.stringify(result)).not.toContain("example");
  });

  it("isolates upstream failure without returning raw errors", async () => {
    const good = fixtureFetch();
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).hostname === "failed.example")
        throw new Error("credential=private");
      return good(input, init);
    });
    const result = await readHostStatus(
      { ...config, test: { url: "https://failed.example" } },
      fetcher,
      () => now,
    );
    expect(result.hosts[0]?.status).toBe("available");
    expect(result.hosts[1]).toEqual({
      id: "test",
      status: "unavailable",
      reason: "upstream_unavailable",
      diagnostic: "upstream_failure",
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("aborts a stalled upstream and clears its deadline", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const result = readHostStatus(config, fetcher, () => now);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await result).hosts[0]).toMatchObject({ reason: "upstream_unavailable" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects oversized or malformed JSON and non-success responses", async () => {
    for (const response of [
      new Response("x".repeat(256 * 1024 + 1)),
      new Response("not json"),
      new Response("private", { status: 401 }),
    ]) {
      const fetcher = vi.fn<typeof fetch>(async () => response);
      expect((await readHostStatus(config, fetcher, () => now)).hosts[0]?.status).toBe(
        "unavailable",
      );
    }
  });

  it("reads only fixed server configuration keys and rejects URL credentials", async () => {
    expect(
      hostStatusConfigFromEnv({
        T3CODE_NETDATA_VPS_URL: "https://example",
        T3CODE_NETDATA_OTHER_URL: "https://untrusted",
      }),
    ).toEqual({ vps: { url: "https://example" } });
    const fetcher = fixtureFetch();
    expect(
      (await readHostStatus({ vps: { url: "https://user:secret@example" } }, fetcher)).hosts[0],
    ).toMatchObject({ reason: "invalid_response" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
