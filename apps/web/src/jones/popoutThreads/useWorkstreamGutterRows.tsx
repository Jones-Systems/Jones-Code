import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isPersonalThreadRoutedUnseen } from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  buildProjectGroups,
  memberIconFallbacks,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MouseEvent as ReactMouseEvent } from "react";

import { NonSortableThreadRow } from "../../components/sidebar/SidebarThreadRow";
import {
  resolveSidebarRowLayout,
  setSidebarRowTokenForm,
} from "../../components/sidebar/sidebarRowLayout";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useClientSettings } from "../../hooks/useSettings";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useProjects, useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";

const noop = () => {};

/**
 * Returns the render function for one Workstream row outside the sidebar: the sidebar's own card.
 * Choosing a row only calls `onSelect`, never navigating the main view or touching the sidebar's
 * selection. Settling, snoozing, pinning, renaming and the context menu need sidebar state, so a
 * gutter does not offer them.
 */
export function useWorkstreamGutterRows(input: {
  /** The thread the gutter shows live; its row is the active one. */
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly onSelect: (threadRef: ScopedThreadRef) => void;
}) {
  const { activeThreadRef, onSelect } = input;
  const activeKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const serverConfigs = useServerConfigs();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...serverConfigs].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const environments = useEnvironmentIdentities();
  const machineByEnvironmentId = useEnvironmentMachines();
  const projects = useProjects();
  const projectGroups = useSidebarProjectGroups();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const workstreamState = usePersonalWorkstreams().state;

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjectRefs.map(
        (project) => [`${project.environmentId}:${project.projectId}`, group.displayName] as const,
      ),
    ),
  );
  // From projects alone, as the sidebar builds them, so a row's icon does not change with threads.
  const projectIconFallbacksByKey = new Map(
    buildProjectGroups({
      projects,
      settings: groupingSettings,
      preferredEnvironmentId: primaryEnvironmentId,
      groupScratchProjects: true,
    }).flatMap((group) => {
      const members = group.members.map((member) => member.project);
      return members.flatMap((member) => {
        const fallbacks = memberIconFallbacks(members, group.representative, member);
        return fallbacks.length > 0
          ? [[`${member.environmentId}:${member.id}`, fallbacks] as const]
          : [];
      });
    }),
  );
  // A gutter is narrow, so its titles wrap onto a second line whatever the sidebar's own layout
  // says. No line is held open, so a title that fits keeps its card at one line.
  const rowLayout = {
    ...setSidebarRowTokenForm(resolveSidebarRowLayout(storedRowLayout), "title", "wrap"),
    keepLines: [],
  };

  return (thread: EnvironmentThreadShell) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const projectKey = `${thread.environmentId}:${thread.projectId}` as const;
    return (
      <NonSortableThreadRow
        key={threadKey}
        thread={thread}
        variant="card"
        layout={rowLayout}
        variantAction="settle"
        settlementSupported={false}
        snoozeSupported={false}
        pinningSupported={false}
        multiplePullRequestsSupported={serverConfigs.has(thread.environmentId)}
        isPinned={thread.pinnedAt != null}
        dropVerb={null}
        dragOverPinned={false}
        sweepAction={null}
        snoozedUntil={null}
        wokeAt={null}
        isActive={activeKey === threadKey}
        isRoutedUnseen={isPersonalThreadRoutedUnseen(workstreamState, thread)}
        isRouteThread={false}
        readOpensPullRequestsInRightPanel={() => false}
        jumpLabel={null}
        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
        environmentMachine={machineByEnvironmentId.get(thread.environmentId) ?? "server"}
        project={projectByKey.get(projectKey) ?? null}
        projectIconFallbacks={projectIconFallbacksByKey.get(projectKey)}
        projectDisplayName={projectDisplayNameByKey.get(projectKey) ?? null}
        providerEntryByInstanceId={
          providerEntriesByEnvironment.get(thread.environmentId) ?? new Map()
        }
        timestampFormat={timestampFormat}
        onThreadClick={(_event: ReactMouseEvent, threadRef) => onSelect(threadRef)}
        onThreadActivate={onSelect}
        onStartRename={noop}
        onRenameTitleChange={noop}
        onCommitRename={noop}
        onCancelRename={noop}
        isRenaming={false}
        renamingTitle=""
        onContextMenu={noop}
        onSettle={noop}
        onActionSweepStart={noop}
        onUnsettle={noop}
        onSnooze={noop}
        onUnsnooze={noop}
        onUnpin={noop}
        onAcknowledgeWoke={noop}
      />
    );
  };
}
