import { useAtomValue } from "@effect/atom-react";
import { createWorkspaceInspectionAtoms } from "@t3tools/client-runtime/jones/workspaceInspection";
import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import { AuthAccessReadScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import {
  WORKSPACE_INSPECTION_VERSION,
  type SourceReadGrant,
} from "@t3tools/contracts/jones/workspaceInspection";
import { useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";

import { Switch } from "~/components/ui/switch";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { ExcludedProjectList } from "../settings/ExcludedProjectList";
import {
  SettingsDisclosure,
  SettingsErrorText,
  SettingsInlineDisclosure,
  SettingsItemRow,
} from "../settings/settingsKit";

const workspaceInspection = createWorkspaceInspectionAtoms(connectionAtomRuntime);

export function InboundWorkspaceInspectionSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const supported =
    environment?.serverConfig?.environment.capabilities.workspaceInspectionVersion ===
    WORKSPACE_INSPECTION_VERSION;
  const hasReadScope = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canRead = supported && hasReadScope;
  const canWrite = useAtomValue(workspaceInspection.setGrant.permissionAtom(environmentId));
  const grants = useEnvironmentQuery(
    canRead ? workspaceInspection.grants({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const sidebarProjectGroups = useSidebarProjectGroups();
  const projects = sortProjectsByGroupOrder(
    useProjects().filter(
      (project) => project.environmentId === environmentId && project.isScratch !== true,
    ),
    sidebarProjectGroups,
  );
  useLiveRefresh(
    () => {
      if (canRead && !grants.isPending) grants.refresh();
    },
    { key: `worktree-reading-grants:${environmentId}`, intervalMs: null, refreshOnShow: true },
  );
  if (!canRead) return null;
  if (grants.error) {
    return (
      <SettingsItemRow
        title={<span className="font-medium">{gt`Inbound worktree access`}</span>}
        description={gt`Could not load inbound worktree access.`}
      />
    );
  }
  if (!grants.data?.grants.length) return null;
  const allowed = grants.data.grants.filter((grant) => grant.enabled).length;

  return (
    <SettingsDisclosure
      title={gt`Inbound worktree access`}
      summary={gt`${{ allowed }} of ${{ total: grants.data.grants.length }} allowed`}
      description={gt`Let agents on a paired machine inspect source files, Git changes, and untracked edits for threads on this environment.`}
    >
      {grants.data.grants.map((grant) => (
        <InboundGrantRow
          key={grant.sessionId}
          environmentId={environmentId}
          grant={grant}
          canWrite={canWrite && !grants.isPending}
          projects={projects}
          refresh={grants.refresh}
        />
      ))}
    </SettingsDisclosure>
  );
}

function InboundGrantRow({
  environmentId,
  grant,
  canWrite,
  projects,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly grant: SourceReadGrant;
  readonly canWrite: boolean;
  readonly projects: readonly { id: ProjectId; title: string }[];
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const label = useId();
  const setGrant = useAtomCommand(workspaceInspection.setGrant, {
    label: "set inbound worktree access",
  });
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const update = async (enabled: boolean, excludedProjectIds: readonly ProjectId[]) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setFailed(false);
    let succeeded: boolean;
    try {
      const result = await setGrant({
        environmentId,
        input: {
          sessionId: grant.sessionId,
          expectedRevision: grant.revision,
          enabled,
          excludedProjectIds,
        },
      });
      succeeded = result._tag === "Success";
    } catch {
      succeeded = false;
    }
    saving.current = false;
    setBusy(false);
    if (!succeeded) {
      setFailed(true);
      refresh();
    }
  };
  const allowLabel = gt`Allow reading thread worktrees (read-only)`;
  return (
    <SettingsItemRow
      inset
      role="group"
      aria-labelledby={label}
      title={
        <span id={label} className="font-medium">
          {grant.label}
        </span>
      }
      description={allowLabel}
      control={
        <Switch
          size="sm"
          aria-label={allowLabel}
          aria-describedby={label}
          checked={grant.enabled}
          disabled={!canWrite || busy}
          onCheckedChange={(enabled) => void update(enabled, grant.excludedProjectIds)}
        />
      }
    >
      {projects.length > 0 ? (
        <SettingsInlineDisclosure
          label={
            grant.excludedProjectIds.length === 0
              ? gt`Excluded projects`
              : gt`Excluded projects (${{ count: grant.excludedProjectIds.length }})`
          }
        >
          <ExcludedProjectList
            projects={projects}
            excludedProjectIds={grant.excludedProjectIds}
            limit={100}
            disabled={!canWrite || busy}
            onChange={(excludedProjectIds) => void update(grant.enabled, excludedProjectIds)}
          />
        </SettingsInlineDisclosure>
      ) : null}
      <SettingsErrorText className="pt-1">
        {failed ? gt`Could not save worktree access.` : null}
      </SettingsErrorText>
    </SettingsItemRow>
  );
}
