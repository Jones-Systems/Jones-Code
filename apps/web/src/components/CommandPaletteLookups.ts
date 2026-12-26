import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useClientSettings } from "../hooks/useSettings";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { projectIconFallbacksByKeyAtom } from "../state/projects";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";

interface EnvironmentLocationSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly isLocal: boolean;
  readonly machine: EnvironmentMachineKind;
}

function sameLocationSources(
  left: ReadonlyArray<EnvironmentLocationSource>,
  right: ReadonlyArray<EnvironmentLocationSource>,
): boolean {
  return (
    left.length === right.length &&
    left.every((source, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        other.environmentId === source.environmentId &&
        other.label === source.label &&
        other.isPrimary === source.isPrimary &&
        other.isLocal === source.isLocal &&
        other.machine === source.machine
      );
    })
  );
}

// Only what the palette shows of each environment, so a settings or keybindings push does not
// rebuild every palette row.
const environmentLocationSourcesAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].map(
    ([environmentId, presentation]): EnvironmentLocationSource => {
      const isPrimary = presentation.entry.target._tag === "PrimaryConnectionTarget";
      return {
        environmentId,
        label: presentation.entry.target.label,
        isPrimary,
        isLocal: isPrimary || isDesktopLocalConnectionTarget(presentation.entry.target),
        machine: resolveEnvironmentMachineKind(presentation.serverConfig),
      };
    },
  ),
).pipe(
  Atom.withEquality(sameLocationSources),
  Atom.withLabel("command-palette:environment-locations"),
);

// Each helper reads its own source hook so the compiler caches the derived value on that
// source. Taking the source as an argument instead leaves the helper hook-free, and the
// compiler then treats it as a plain function and caches nothing.
export function useEnvironmentLookups() {
  const gt = useGT();
  const sources = useAtomValue(environmentLocationSourcesAtom);
  const environmentLabelById = new Map(
    sources.map((source) => [source.environmentId, source.label] as const),
  );
  const projectEnvironmentLocationById = new Map(
    sources.map(
      (source) =>
        [
          source.environmentId,
          {
            kind: source.isLocal ? "local" : "remote",
            label: source.isPrimary
              ? gt({ context: "machine location" })`Local`
              : source.isLocal
                ? gt`${{ label: source.label }} (Local)`
                : source.label,
            machine: source.machine,
          },
        ] as const,
    ),
  );
  return { environmentLabelById, projectEnvironmentLocationById };
}

export function useProjectLookups() {
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectIconFallbacksByKey = useAtomValue(projectIconFallbacksByKeyAtom(groupingSettings));
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return { projectByKey, projectIconFallbacksByKey };
}

export const selectCommandPaletteClientSettings = (settings: ClientSettings) => ({
  sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
  sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  sidebarProjectSortOrder: settings.sidebarProjectSortOrder,
  sidebarThreadSortOrder: settings.sidebarThreadSortOrder,
});

// The palette follows the sidebar's Jones presentation order for project groups.
export function useSortedProjectGroups() {
  return useSidebarProjectGroups();
}
