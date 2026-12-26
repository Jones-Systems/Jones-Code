import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { SIDEBAR_ENVIRONMENT_FILTERS } from "../environmentFilters/model";
import { resolveMachineIdentity } from "../remoteAgentLineage/model";

export interface InstallDeviceName {
  /** The compact name shown in tabs, rows and headers, matching the sidebar device pills. */
  readonly short: string;
  /** The full device name, kept for hover and technical details. */
  readonly full: string;
  /** The name matched a known machine rather than passing through unchanged. */
  readonly known?: boolean;
}

const PILL_NAMES = {
  vps: "VPS",
  test: "Test",
  mini: "Mini",
  laptop: "Laptop",
} as const satisfies Record<string, (typeof SIDEBAR_ENVIRONMENT_FILTERS)[number]>;

/**
 * Display names only. The environment ID stays the key for routing, IPC and recovery; a short
 * name never selects a device.
 */
export function installDeviceName(
  label: string | null | undefined,
  kind?: EnvironmentMachineKind | null,
): InstallDeviceName {
  const machine = resolveMachineIdentity(label, kind);
  return machine.identity === "unknown"
    ? { short: machine.label, full: machine.label }
    : { short: PILL_NAMES[machine.identity], full: machine.label, known: true };
}

/**
 * Short names for a set of devices. When two devices share a short name, both keep their full
 * names so tabs and accessible names stay distinct.
 */
export function installDeviceNames<Key>(
  entries: readonly {
    readonly key: Key;
    readonly label: string | null | undefined;
    /** The full name when `label` is already compact. */
    readonly fullLabel?: string | undefined;
  }[],
): ReadonlyMap<Key, InstallDeviceName> {
  const names = entries.map(({ key, label, fullLabel }) => {
    const name = installDeviceName(label);
    return {
      key,
      name: fullLabel === undefined ? name : { short: name.short, full: fullLabel },
    };
  });
  const counts = new Map<string, number>();
  for (const { name } of names) counts.set(name.short, (counts.get(name.short) ?? 0) + 1);
  return new Map(
    names.map(({ key, name }) => [
      key,
      (counts.get(name.short) ?? 0) > 1 ? { short: name.full, full: name.full } : name,
    ]),
  );
}
