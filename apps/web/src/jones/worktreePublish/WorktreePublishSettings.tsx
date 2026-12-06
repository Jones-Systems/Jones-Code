import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import { AuthAccessWriteScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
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
import { Checkbox } from "~/components/ui/checkbox";
import { Switch } from "~/components/ui/switch";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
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
        return gt("Deny all publish requests");
      case "ask_owner":
        return gt("Ask owner for approval (recommended)");
      case "auto_clean":
        return gt("Auto-publish clean branches (non-default, no secrets)");
      case "auto_clean_and_wip":
        return gt("Auto-publish clean + tracked WIP (private remotes only)");
    }
  };

  const refresh = async () => {
    if (!enabled) return;
    try {
      const next = await worktreePublishApi.getPolicy(environmentId);
      setSnapshot(next);
      setError(null);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt("Could not load worktree publish policy."),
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
            cause instanceof Error ? cause.message : gt("Could not load worktree publish policy."),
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
      setError(
        cause instanceof Error ? cause.message : gt("Could not update auto-publish setting."),
      );
      await refresh();
    } finally {
      setBusy(false);
    }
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
      setError(
        cause instanceof Error ? cause.message : gt("Could not update link publish policy."),
      );
      await refresh();
    } finally {
      setBusy(false);
    }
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
      setError(cause instanceof Error ? cause.message : gt("Could not reclaim branch ownership."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3 border-t border-border px-4 py-3">
      <div>
        <h3 className="text-sm font-medium">
          <T>Inbound worktree publish requests</T>
        </h3>
        <p className="text-xs text-muted-foreground">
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
          <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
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
              aria-label={gt("Allow automatic worktree publishing")}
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
                className="space-y-2 rounded-md border border-border px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{policy.label}</span>
                  <select
                    aria-label={gt("Worktree publish policy for {label}", { label: policy.label })}
                    className="rounded-md border border-input bg-background px-2 py-1 text-xs"
                    value={policy.mode}
                    disabled={busy}
                    onChange={(event) => {
                      const nextMode = event.target.value as WorktreePublishPolicyMode;
                      void updateLink(policy, nextMode, policy.excludedProjectIds);
                    }}
                  >
                    {POLICY_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {policyModeLabel(mode)}
                      </option>
                    ))}
                  </select>
                </div>

                {projects.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">
                      <T>Excluded projects:</T>
                    </p>
                    <div className="flex flex-wrap gap-3">
                      {projects.map((project) => {
                        const excluded = policy.excludedProjectIds.includes(project.id);
                        return (
                          <label key={project.id} className="flex items-center gap-1.5 text-xs">
                            <Checkbox
                              checked={excluded}
                              disabled={busy}
                              onCheckedChange={(checked) => {
                                const next =
                                  checked === true
                                    ? [...policy.excludedProjectIds, project.id]
                                    : policy.excludedProjectIds.filter((id) => id !== project.id);
                                void updateLink(policy, policy.mode, next);
                              }}
                            />
                            <span>{project.title}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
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
