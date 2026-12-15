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
import { Switch } from "~/components/ui/switch";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { ExcludedProjectList } from "../settings/ExcludedProjectList";
import {
  SettingsDisclosure,
  SettingsErrorText,
  SettingsInlineDisclosure,
  SettingsItemRow,
  SettingsSelect,
} from "../settings/settingsKit";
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

  const refresh = async () => {
    if (!enabled) return;
    try {
      const next = await worktreePublishApi.getPolicy(environmentId);
      setSnapshot(next);
      setError(null);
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

  const summary = snapshot
    ? [
        snapshot.autoPublishEnabled ? gt`Automatic publishing on` : gt`Owner approval`,
        snapshot.activeFences.length === 1
          ? gt`1 active handover`
          : snapshot.activeFences.length > 1
            ? gt`${{ count: snapshot.activeFences.length }} active handovers`
            : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : error
      ? gt`Unavailable`
      : gt`Loading…`;

  return (
    <SettingsDisclosure
      title={<T>Inbound worktree publish requests</T>}
      summary={summary}
      description={
        <T>
          Control how paired machines request branches or WIP snapshots from this environment.
          Requests default to owner approval; takeover always requires owner approval.
        </T>
      }
    >
      {error ? (
        <SettingsItemRow inset title={<SettingsErrorText>{error}</SettingsErrorText>} />
      ) : null}

      {snapshot ? (
        <>
          <SettingsItemRow
            inset
            title={
              <span className="font-medium">
                <T>Allow automatic worktree publishing</T>
              </span>
            }
            description={
              <T>
                Keep OFF on personal laptops. Only enable on trusted worker peers where clean
                snapshots may push without an approval click.
              </T>
            }
            control={
              <Switch
                checked={snapshot.autoPublishEnabled}
                disabled={busy}
                aria-label={gt`Allow automatic worktree publishing`}
                onCheckedChange={(checked) => {
                  void toggleEnvironmentAuto(checked);
                }}
              />
            }
          />

          {snapshot.policies.length === 0 ? (
            <SettingsItemRow
              inset
              title={
                <span className="text-muted-foreground">
                  <T>No active inbound peer links yet. New inbound links default to Ask owner.</T>
                </span>
              }
            />
          ) : (
            snapshot.policies.map((policy) => (
              <SettingsItemRow
                key={policy.sessionId}
                inset
                role="group"
                aria-label={policy.label}
                title={<span className="font-medium">{policy.label}</span>}
                control={
                  <SettingsSelect<WorktreePublishPolicyMode>
                    label={gt`Worktree publish policy for ${{ label: policy.label }}`}
                    value={policy.mode}
                    disabled={busy}
                    className="sm:w-64"
                    options={POLICY_MODES.map((mode) => [mode, policyModeLabel(mode)] as const)}
                    onChange={(nextMode) => {
                      void updateLink(policy, nextMode, policy.excludedProjectIds);
                    }}
                  />
                }
              >
                {projects.length > 0 ? (
                  <SettingsInlineDisclosure
                    label={
                      policy.excludedProjectIds.length === 0
                        ? gt`Excluded projects`
                        : gt`Excluded projects (${{ count: policy.excludedProjectIds.length }})`
                    }
                  >
                    <ExcludedProjectList
                      projects={projects}
                      excludedProjectIds={policy.excludedProjectIds}
                      disabled={busy}
                      onChange={(next) => {
                        void updateLink(policy, policy.mode, next);
                      }}
                    />
                  </SettingsInlineDisclosure>
                ) : null}
              </SettingsItemRow>
            ))
          )}

          {snapshot.activeFences.map((fence) => (
            <SettingsItemRow
              key={fence.fenceId}
              inset
              title={
                <>
                  <span className="font-mono text-xs font-medium">{fence.branch}</span>
                  <Badge variant="warning" size="sm">
                    <T>
                      Held by <Var>{fence.holderLabel}</Var>
                    </T>
                  </Badge>
                </>
              }
              description={
                <T>
                  Active branch handover in <Var>{fence.projectTitle}</Var>
                </T>
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    void reclaimFence(fence.fenceId, fence.generation);
                  }}
                >
                  <T>Reclaim</T>
                </Button>
              }
            />
          ))}
        </>
      ) : null}
    </SettingsDisclosure>
  );
}
