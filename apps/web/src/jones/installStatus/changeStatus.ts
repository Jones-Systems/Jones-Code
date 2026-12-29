import type { JonesMachineBuilds } from "@t3tools/contracts/jones/jonesUpdates";
import {
  resolveJonesSourceCurrency,
  type JonesSourceComparison,
} from "../fleetUpdates/sourceCurrency";

export function parseChange(text: string): string | null {
  const value = text.trim().toLowerCase();
  const url =
    /^https:\/\/github\.com\/jones-systems\/jones-code\/(pull|commit)\/([^/?#]+)\/?(?:[?#].*)?$/.exec(
      value,
    );
  const ref = url?.[2] ?? value;
  const number = /^#?([1-9][0-9]{0,9})$/.exec(ref);
  if (url?.[1] !== "commit" && number) return "pr-" + number[1];
  return url?.[1] !== "pull" && /^[a-f0-9]{7,40}$/.test(ref) ? ref : null;
}

export type Machine = {
  readonly label: string;
  readonly builds: JonesMachineBuilds | null;
  readonly offline: boolean;
  readonly checkedAt: number;
};

export function changeRows(
  machines: readonly Machine[],
  change: string,
  comparisons: readonly JonesSourceComparison[],
) {
  const contains = (sha: string | null) => {
    const order = resolveJonesSourceCurrency({
      installedSource: sha ?? undefined,
      targetSource: change,
      comparison: comparisons.find((pair) => pair.head === change && pair.base === sha),
    });
    if (order === "unknown") return null;
    return order === "current" || order === "ahead";
  };
  return machines.flatMap(({ label, builds, offline, checkedAt }, machineIndex) => {
    const server = builds?.server;
    const desktop = builds?.desktop;
    const separate =
      desktop &&
      (desktop.version !== server?.version || desktop.sha !== server?.sha || !desktop.sha);
    const parts = separate ? [server, desktop] : [server];
    return parts.map((build, index) => {
      const running = offline ? null : contains(build?.sha ?? null);
      const installed = contains(builds?.installed ?? null);
      const status =
        running === true
          ? "running"
          : running === null
            ? "unknown"
            : installed === true
              ? "restart"
              : builds?.installed && installed === null
                ? "unknown"
                : "missing";
      return {
        label,
        machineIndex,
        part: separate ? (index === 0 ? ("server" as const) : ("desktop" as const)) : null,
        build,
        checkedAt,
        offline,
        status,
      } as const;
    });
  });
}

/** Collapse matching desktop/server exceptions, but name the part if only one is affected. */
export function changeSummary(
  rows: readonly (ReturnType<typeof changeRows>[number] & { name: string })[],
) {
  const groups = { missing: [] as string[], restart: [] as string[], unknown: [] as string[] };
  for (const row of rows) {
    if (row.status === "running") continue;
    const both =
      row.part &&
      rows.some(
        (other) =>
          other.machineIndex === row.machineIndex &&
          other.part !== row.part &&
          other.status === row.status,
      );
    if (both && row.part === "desktop") continue;
    groups[row.status].push(both ? row.label : row.name);
  }
  return {
    allRunning: rows.length > 0 && rows.every((row) => row.status === "running"),
    ...groups,
  };
}
