import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  WORKTREE_PUBLISH_VERSION,
  type WorktreePublishLinkPolicy,
  type WorktreePublishPolicyMode,
  type WorktreePublishPolicySnapshot,
} from "@t3tools/contracts/jones/worktreePublish";
import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { ProjectExclusions } from "../workspaceInspection/ProjectExclusions";
import { worktreePublishApi } from "./api";

const POLICY_MODES: readonly WorktreePublishPolicyMode[] = [
  "deny",
  "ask_owner",
  "auto_clean",
  "auto_clean_and_wip",
];

export function WorktreePublishSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const supported =
    environment?.serverConfig?.environment.capabilities.worktreePublishVersion ===
    WORKTREE_PUBLISH_VERSION;
  const hasWriteScope = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const enabled = supported && hasWriteScope;

  const [snapshot, setSnapshot] = useState<WorktreePublishPolicySnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sidebarProjectGroups = useSidebarProjectGroups();
  const projects = sortProjectsByGroupOrder(
    useProjects().filter(
      (project) => project.environmentId === environmentId && project.isScratch !== true,
    ),
    sidebarProjectGroups,
  );

  const policyModeLabel = (mode: WorktreePublishPolicyMode): string => {
    switch (mode) {
      case "deny":
        return gt`Deny all publish requests`;
      case "ask_owner":
        return gt`Ask owner for approval (recommended)`;
      case "auto_clean":
        return gt`Auto-publish clean branches (non-default, no secrets)`;
      case "auto_clean_and_wip":
        return gt`Auto-publish clean + tracked WIP (private remotes only)`;
    }
  };

  // Runs after a change, so it leaves the reason a change failed in place.
  const refresh = async () => {
    if (!enabled) return;
    try {
      setSnapshot(await worktreePublishApi.getPolicy(environmentId));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt`Could not load worktree publish policy.`,
      );
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch worktree publish policy when this settings panel mounts or switches environments.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    worktreePublishApi
      .getPolicy(environmentId, { signal: controller.signal })
      .then((next) => {
        if (!controller.signal.aborted) {
          setSnapshot(next);
          setError(null);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(
            cause instanceof Error ? cause.message : gt`Could not load worktree publish policy.`,
          );
        }
      });
    return () => {
      controller.abort();
    };
  }, [enabled, environmentId, gt]);

  if (!enabled) return null;

  const toggleEnvironmentAuto = async (autoPublishEnabled: boolean) => {
    if (!snapshot || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await worktreePublishApi.updatePolicy(environmentId, {
        kind: "environment",
        autoPublishEnabled,
        expectedRevision: snapshot.settingsRevision,
      });
      setSnapshot(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not update auto-publish setting.`);
      await refresh();
    }
    setBusy(false);
  };

  const updateLink = async (
    policy: WorktreePublishLinkPolicy,
    mode: WorktreePublishPolicyMode,
    excludedProjectIds: readonly ProjectId[],
  ) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await worktreePublishApi.updatePolicy(environmentId, {
        kind: "link",
        sessionId: policy.sessionId,
        mode,
        excludedProjectIds,
        expectedRevision: policy.revision,
      });
      setSnapshot(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not update link publish policy.`);
      await refresh();
    }
    setBusy(false);
  };

  const reclaimFence = async (fenceId: string, generation: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await worktreePublishApi.reclaimTakeover(environmentId, fenceId, {
        expectedGeneration: generation,
        fastForward: false,
      });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not reclaim branch ownership.`);
    }
    setBusy(false);
  };

  return (
    <section className="space-y-3 wrap-anywhere border-t border-border px-3 py-4 sm:px-4">
      <div>
        <h3 className="text-sm font-medium">
          <T>Inbound worktree publish requests</T>
        </h3>
        <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted-foreground">
          <T>
            Control how paired machines request branches or WIP snapshots from this environment.
            Requests default to owner approval; takeover always requires owner approval.
          </T>
        </p>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {snapshot ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/40 p-3">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">
                <T>Allow automatic worktree publishing</T>
              </p>
              <p className="text-xs text-muted-foreground">
                <T>
                  Keep OFF on personal laptops. Only enable on trusted worker peers where clean
                  snapshots may push without an approval click.
                </T>
              </p>
            </div>
            <Switch
              checked={snapshot.autoPublishEnabled}
              disabled={busy}
              aria-label={gt`Allow automatic worktree publishing`}
              onCheckedChange={(checked) => {
                void toggleEnvironmentAuto(checked);
              }}
            />
          </div>

          {snapshot.policies.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No active inbound peer links yet. New inbound links default to Ask owner.</T>
            </p>
          ) : (
            snapshot.policies.map((policy) => (
              <div
                key={policy.sessionId}
                className="space-y-3 rounded-lg border border-border/70 bg-background/40 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="min-w-0 text-sm font-medium">{policy.label}</h4>
                  <Select
                    items={POLICY_MODES.map((mode) => ({
                      value: mode,
                      label: policyModeLabel(mode),
                    }))}
                    value={policy.mode}
                    disabled={busy}
                    onValueChange={(mode) => {
                      if (mode !== null) void updateLink(policy, mode, policy.excludedProjectIds);
                    }}
                  >
                    <SelectTrigger
                      size="compact"
                      valueSizing
                      aria-label={gt`Worktree publish policy for ${{ label: policy.label }}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {POLICY_MODES.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {policyModeLabel(mode)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <ProjectExclusions
                  projects={projects}
                  excludedProjectIds={policy.excludedProjectIds}
                  disabled={busy}
                  limit={100}
                  onChange={(ids) => void updateLink(policy, policy.mode, ids)}
                />
              </div>
            ))
          )}

          {snapshot.activeFences.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                <T>Active branch handovers</T>
              </p>
              {snapshot.activeFences.map((fence) => (
                <div
                  key={fence.fenceId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-medium">{fence.branch}</span>
                    <span className="text-muted-foreground">({fence.projectTitle})</span>
                    <Badge variant="warning">
                      <T>
                        Held by <Var>{fence.holderLabel}</Var>
                      </T>
                    </Badge>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      void reclaimFence(fence.fenceId, fence.generation);
                    }}
                  >
                    <T>Reclaim</T>
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
