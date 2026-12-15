import type { HostStatus, HostStatusSnapshot } from "@t3tools/contracts";
export { fetchHostStatus } from "./jones/hostStatus/state";

export const HOST_STATUS_NAMES = {
  vps: "VPS",
  test: "Test",
  mini: "Mini",
  home: "Laptop",
} as const;
export const HOST_STATUS_IDS = ["vps", "test", "mini", "home"] as const;

const HOST_STATUS_MAX_AGE_MS = 30_000;
const HOST_STATUS_MAX_FUTURE_SKEW_MS = 5_000;
// oxlint-disable-next-line t3code/no-em-dash-copy -- Owner-approved missing-reading symbol, not prose punctuation.
const UNAVAILABLE_READING = "—";

type MetricHealth = "healthy" | "warning" | "elevated" | "critical";
type HostMetricHealth = MetricHealth | "unavailable";

const HEALTH_SEVERITY: Record<MetricHealth, number> = {
  healthy: 0,
  warning: 1,
  elevated: 2,
  critical: 3,
};

const STORAGE_FREE_THRESHOLDS = {
  vps: { warningBelowPercent: 5, criticalBelowPercent: 3 },
  test: { warningBelowPercent: 5, criticalBelowPercent: 3 },
  mini: { warningBelowPercent: 5, criticalBelowPercent: 3 },
  home: { warningBelowPercent: 3.5, criticalBelowPercent: 2 },
} as const;

function utilizationHealth(percent: number): MetricHealth {
  return percent > 90
    ? "critical"
    : percent > 75
      ? "elevated"
      : percent >= 50
        ? "warning"
        : "healthy";
}

function storageFreeHealth(
  id: HostStatus["id"],
  availableStorageBytes: number | undefined,
  totalStorageBytes: number | undefined,
): HostMetricHealth {
  if (
    availableStorageBytes === undefined ||
    totalStorageBytes === undefined ||
    totalStorageBytes <= 0
  ) {
    return "unavailable";
  }
  const freePercent = (availableStorageBytes / totalStorageBytes) * 100;
  const thresholds = STORAGE_FREE_THRESHOLDS[id];
  if (freePercent < thresholds.criticalBelowPercent) return "critical";
  if (freePercent < thresholds.warningBelowPercent) return "warning";
  return "healthy";
}

function worstHealth(base: MetricHealth, ...others: ReadonlyArray<HostMetricHealth>): MetricHealth {
  let worst = base;
  for (const health of others) {
    if (health !== "unavailable" && HEALTH_SEVERITY[health] > HEALTH_SEVERITY[worst]) {
      worst = health;
    }
  }
  return worst;
}

function freshHostStatus(host: HostStatus, now: number): HostStatus {
  if (host.status === "unavailable") return host;
  const age = now - Date.parse(host.sampledAt);
  return !Number.isFinite(age) ||
    age < -HOST_STATUS_MAX_FUTURE_SKEW_MS ||
    age >= HOST_STATUS_MAX_AGE_MS
    ? { id: host.id, status: "unavailable", reason: "stale" }
    : host;
}

export function hostStatusMetrics(sample: HostStatus | undefined) {
  const host = sample && freshHostStatus(sample, Date.now());
  if (!host || host.status === "unavailable") {
    const reason = !host
      ? "Waiting for host status"
      : {
          not_configured: "Not configured",
          upstream_unavailable: "Host status source unavailable",
          invalid_response: "Invalid host status response",
          stale: "Host status sample is stale",
        }[host.reason];
    const diagnosis =
      host?.reason === "stale" && host.diagnostic === "collector_disconnected"
        ? [
            "Host status collector is disconnected",
            "Check the collector connection to the Netdata parent",
          ]
        : host?.reason === "stale" && host.diagnostic === "sample_expired"
          ? ["Host status sample has expired", "Wait for a recent collector sample"]
          : host?.reason === "upstream_unavailable" && host.diagnostic === "upstream_failure"
            ? [reason, "Check the host status source connection"]
            : undefined;
    const tooltipLines = diagnosis
      ? [...diagnosis, "Retries every 10 seconds while visible"]
      : [reason];
    return {
      cpu: UNAVAILABLE_READING,
      ram: UNAVAILABLE_READING,
      cpuHealth: "unavailable",
      ramHealth: "unavailable",
      storageHealth: "unavailable",
      health: "unavailable",
      detail: tooltipLines.join(". "),
      tooltipLines,
    } as const;
  }
  const cpuDemandPercent = host.cpuDemandPercent;
  const roundedBusy = Math.round(host.cpuUsagePercent);
  const roundedDemand = cpuDemandPercent === undefined ? undefined : Math.round(cpuDemandPercent);
  const overloadedDemand =
    cpuDemandPercent !== undefined && roundedDemand !== undefined && roundedDemand > 100;
  const cpuHealth = utilizationHealth(overloadedDemand ? cpuDemandPercent : host.cpuUsagePercent);
  const storageHealth = storageFreeHealth(
    host.id,
    host.availableStorageBytes,
    host.totalStorageBytes,
  );
  const cpu = `${overloadedDemand ? roundedDemand : roundedBusy}%`;
  const availableMemoryBytes = host.availableMemoryBytes;
  const formatGB = (bytes: number) => `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;
  const coreUnit = host.logicalCpuCount === 1 ? "core" : "cores";
  const cpuTooltipLine =
    roundedDemand === undefined
      ? `CPU ${roundedBusy}% of total cores`
      : overloadedDemand
        ? `CPU ${roundedBusy}% busy · ${roundedDemand}% demand (+${roundedDemand - 100}% over ${host.logicalCpuCount} ${coreUnit})`
        : `CPU ${roundedBusy}% busy · ${roundedDemand}% demand (${host.logicalCpuCount} ${coreUnit})`;
  const storageLabel =
    host.storageMountPoint &&
    host.storageMountPoint !== "/" &&
    host.storageMountPoint !== "/System/Volumes/Data"
      ? `Storage (${host.storageMountPoint})`
      : "Storage";
  const tooltipLines = [
    cpuTooltipLine,
    ...(host.cpuWaitPercent === undefined
      ? []
      : [
          `CPU wait ${(host.cpuWaitPercent / 10).toFixed(1)}s / 10s (${Math.round(host.cpuWaitPercent)}%)`,
        ]),
    `RAM ${availableMemoryBytes === undefined ? "unavailable" : `${formatGB(availableMemoryBytes)} available of ${formatGB(host.totalMemoryBytes)}`}`,
    ...(host.id === "mini" || host.id === "home"
      ? [
          `Swap I/O ${host.swapIoBytesPerSecond === undefined ? "unavailable" : `${(host.swapIoBytesPerSecond / 1024 ** 2).toFixed(1)} MB/s`}`,
        ]
      : []),
    `${storageLabel} ${host.availableStorageBytes === undefined || host.totalStorageBytes === undefined ? "unavailable" : `${formatGB(host.availableStorageBytes)} free of ${formatGB(host.totalStorageBytes)}`}`,
  ];
  if (host.id === "mini" || host.id === "home") {
    const swap = host.swapIoBytesPerSecond;
    const swapMB = swap === undefined ? undefined : swap / 1024 ** 2;
    const ramHealth: HostMetricHealth =
      swapMB === undefined ? "unavailable" : swapMB > 10 ? "warning" : "healthy";
    const ram = swapMB === undefined ? UNAVAILABLE_READING : `${swapMB.toFixed(1)} MB/s`;
    const health = worstHealth(cpuHealth, ramHealth, storageHealth);
    return {
      health,
      cpuHealth,
      ramHealth,
      storageHealth,
      cpu,
      ram,
      detail: tooltipLines.join(". "),
      tooltipLines,
    } as const;
  }
  const ramHealth: HostMetricHealth =
    availableMemoryBytes === undefined
      ? "unavailable"
      : utilizationHealth(100 * (1 - availableMemoryBytes / host.totalMemoryBytes));
  const ram =
    availableMemoryBytes === undefined
      ? UNAVAILABLE_READING
      : `${Math.round(availableMemoryBytes / 1024 ** 3)} GB`;
  const health = worstHealth(cpuHealth, ramHealth, storageHealth);
  return {
    health,
    cpuHealth,
    ramHealth,
    storageHealth,
    cpu,
    ram,
    detail: tooltipLines.join(". "),
    tooltipLines,
  } as const;
}

export interface HostStatusCache {
  snapshot: HostStatusSnapshot | null;
  settledAt: number;
}

export function observeHostStatus(
  visibility: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
  receive: (snapshot: HostStatusSnapshot | null) => void,
  request: (signal: AbortSignal) => Promise<HostStatusSnapshot>,
  cache: HostStatusCache = { snapshot: null, settledAt: -Infinity },
) {
  let disposed = false;
  let pending = false;
  const abort = new AbortController();
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  };
  const publish = (snapshot: HostStatusSnapshot | null) => {
    clearExpiry();
    if (snapshot === null) {
      cache.snapshot = null;
      receive(null);
      return;
    }
    const now = Date.now();
    const hosts = snapshot.hosts.map((host) => freshHostStatus(host, now));
    cache.snapshot = { ...snapshot, hosts };
    receive(cache.snapshot);
    const deadlines = hosts.flatMap((host) =>
      host.status === "available" ? [Date.parse(host.sampledAt) + HOST_STATUS_MAX_AGE_MS] : [],
    );
    if (deadlines.length > 0) {
      expiryTimer = setTimeout(
        () => {
          if (!disposed) publish({ ...snapshot, hosts });
        },
        Math.min(...deadlines) - now,
      );
    }
  };
  const schedule = () => {
    clearTimeout(pollTimer);
    if (disposed || pending || visibility.visibilityState !== "visible") return;
    const delay = cache.settledAt + 10_000 - Date.now();
    if (delay <= 0) void refresh();
    else pollTimer = setTimeout(() => void refresh(), delay);
  };
  const refresh = async () => {
    if (disposed || pending || visibility.visibilityState !== "visible") return;
    pending = true;
    try {
      const snapshot = await request(abort.signal);
      if (!disposed) {
        cache.settledAt = Date.now();
        publish(snapshot);
      }
    } catch {
      if (!disposed) {
        cache.settledAt = Date.now();
        publish(cache.snapshot);
      }
    } finally {
      pending = false;
      schedule();
    }
  };
  const onVisibility = () => {
    publish(cache.snapshot);
    schedule();
  };
  visibility.addEventListener("visibilitychange", onVisibility);
  publish(cache.snapshot);
  schedule();
  return () => {
    disposed = true;
    clearTimeout(pollTimer);
    clearExpiry();
    visibility.removeEventListener("visibilitychange", onVisibility);
    abort.abort();
  };
}
