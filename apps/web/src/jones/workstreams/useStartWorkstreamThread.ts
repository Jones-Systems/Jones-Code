import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import type { NewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";

export type WorkstreamThreadAction =
  | { run: () => void; targetLabel?: string }
  | { disabledReason: string };

function matchesProjectRef(
  project: Pick<SidebarProjectSnapshot, "environmentId" | "id">,
  ref: ScopedProjectRef,
): boolean {
  return project.environmentId === ref.environmentId && project.id === ref.projectId;
}

export function useStartWorkstreamThread(
  projects: readonly SidebarProjectSnapshot[],
  state: PersonalWorkstreamsState,
  currentEnvironmentId: EnvironmentId | null,
  handleNewThread: NewThreadHandler,
  fallbackProjectRefs?: readonly (ScopedProjectRef | null | undefined)[],
): (workstream: PersonalWorkstreamView) => WorkstreamThreadAction {
  const router = useRouter();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const operable = useEnvironmentsWithScope(state.environments, AuthOrchestrationOperateScope);
  const ready = new Set(
    state.environments
      .filter(
        ({ status, confirmed, environmentId }) =>
          status === "ready" && confirmed && operable.has(environmentId),
      )
      .map(({ environmentId }) => environmentId),
  );
  const scratchTargets = [...ready].filter((id) => scratchWorkspaceRootFor(id) !== null);
  const scratchEnvironmentId =
    [primaryEnvironmentId, currentEnvironmentId].find(
      (id) => id !== null && scratchTargets.includes(id),
    ) ?? (scratchTargets.length === 1 ? scratchTargets[0] : undefined);

  const selectTarget = (
    group: SidebarProjectSnapshot,
    preferredRef: ScopedProjectRef | null | undefined,
    preferredEnvironmentId?: EnvironmentId,
  ) => {
    const members = [group, ...group.memberProjects].filter(
      (member) => member.archivedAt == null && ready.has(member.environmentId),
    );
    const project =
      (preferredRef && members.find((member) => matchesProjectRef(member, preferredRef))) ??
      members.find((member) => member.environmentId === preferredEnvironmentId) ??
      members.find((member) => member.environmentId === currentEnvironmentId) ??
      members.find((member) => member.environmentId === primaryEnvironmentId) ??
      members[0];
    return project ? { project, targetLabel: group.displayName } : undefined;
  };

  const recentTarget = (() => {
    for (const ref of fallbackProjectRefs ?? []) {
      if (!ref) continue;
      const group = projects.find(
        (group) =>
          matchesProjectRef(group, ref) ||
          group.memberProjects.some((member) => matchesProjectRef(member, ref)),
      );
      const target = group && selectTarget(group, ref);
      if (target) return target;
    }
    return undefined;
  })();
  const preferredRef = fallbackProjectRefs?.find((ref) => ref != null);

  return (workstream) => {
    const projectKey = workstream.nameIcon?.projectKey;
    const group = projectKey ? projects.find((project) => project.projectKey === projectKey) : null;
    const target = projectKey
      ? group && selectTarget(group, preferredRef, preferredRef?.environmentId)
      : recentTarget;
    const project = target?.project;
    const environmentId = project?.environmentId ?? (projectKey ? undefined : scratchEnvironmentId);
    if (environmentId === undefined) {
      return {
        disabledReason: projectKey
          ? m(msg("Open the linked project on a writable environment."))
          : m(msg("Open a project on a writable environment.")),
      };
    }
    return {
      targetLabel: target?.targetLabel ?? m(msg("No project")),
      run: () => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        const href = router.state.location.href;
        void (async () => {
          const target = project ?? (await openScratchProject(environmentId));
          if (target && router.state.location.href === href) {
            await handleNewThread(scopeProjectRef(target.environmentId, target.id), {
              workstreamId: workstream.id,
            });
          }
        })().catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not start a Workstream thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        });
      },
    };
  };
}
