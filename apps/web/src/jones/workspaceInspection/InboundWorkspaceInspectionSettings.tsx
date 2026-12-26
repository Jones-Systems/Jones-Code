import { useAtomValue } from "@effect/atom-react";
import { createWorkspaceInspectionAtoms } from "@t3tools/client-runtime/jones/workspaceInspection";
import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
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
import { ProjectExclusions, type ExclusionProject } from "./ProjectExclusions";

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
      <p className="px-4 py-2 text-xs text-muted-foreground">
        {gt`Could not load inbound worktree access.`}
      </p>
    );
  }
  if (!grants.data?.grants.length) return null;

  return (
    <section className="space-y-3 wrap-anywhere border-t border-border px-3 py-4 sm:px-4">
      <div>
        <h3 className="text-sm font-medium">{gt`Inbound worktree access`}</h3>
        <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted-foreground">
          {gt`Let agents on a paired machine inspect source files, Git changes, and untracked edits for threads on this environment.`}
        </p>
      </div>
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
    </section>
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
  readonly projects: readonly ExclusionProject[];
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
    <div className="space-y-3 rounded-lg border border-border/70 bg-background/40 p-3">
      <p id={label} className="text-sm font-medium">
        {grant.label}
      </p>
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm">{allowLabel}</span>
        <Switch
          aria-label={allowLabel}
          aria-describedby={label}
          checked={grant.enabled}
          disabled={!canWrite || busy}
          onCheckedChange={(enabled) => void update(enabled, grant.excludedProjectIds)}
        />
      </div>
      <ProjectExclusions
        projects={projects}
        excludedProjectIds={grant.excludedProjectIds}
        disabled={!canWrite || busy}
        limit={100}
        onChange={(excludedProjectIds) => void update(grant.enabled, excludedProjectIds)}
      />
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {gt`Could not save worktree access.`}
        </p>
      ) : null}
    </div>
  );
}
