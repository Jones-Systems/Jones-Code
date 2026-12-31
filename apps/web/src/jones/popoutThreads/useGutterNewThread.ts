import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { PersonalWorkstreamsState } from "@t3tools/client-runtime/jones/workstreams/personal";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useQuietThreadShell } from "../../state/entities";
import { useStartWorkstreamThread } from "../workstreams/useStartWorkstreamThread";

/** Starts a Workstream's new thread from a gutter, preferring the project the gutter shows. */
export function useGutterNewThread(
  state: PersonalWorkstreamsState,
  activeThreadRef: ScopedThreadRef | null,
) {
  const projectGroups = useSidebarProjectGroups();
  const nameIconProjects = pickableProjectGroups(projectGroups).filter(
    (project) => !project.isScratch,
  );
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();
  const activeShell = useQuietThreadShell(activeThreadRef);
  const newThreadAction = useStartWorkstreamThread(
    nameIconProjects,
    state,
    activeThreadRef?.environmentId ?? null,
    handleNewThread,
    [
      activeShell ? scopeProjectRef(activeShell.environmentId, activeShell.projectId) : null,
      defaultProjectRef,
    ],
  );
  return { nameIconProjects, newThreadAction };
}
