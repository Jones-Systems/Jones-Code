import { RegistryContext } from "@effect/atom-react";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { use, useContext } from "react";

import { OrchestratorThreadLinkContext } from "../../jones/mobileOrchestrator/directThreadNavigation";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { linkedThreadRouteParams } from "./linkedThreadRoute";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/**
 * Opens a thread that a link or chip in `viaEnvironmentId` points at: in place when this app is
 * connected to its environment, else read-only through `viaEnvironmentId`'s link to it.
 */
export function useOpenThreadLink(viaEnvironmentId: EnvironmentId | null) {
  const openFromOrchestrator = use(OrchestratorThreadLinkContext);
  const registry = useContext(RegistryContext);
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const linkedEnvironments = useLinkedEnvironments(viaEnvironmentId);
  return (thread: ScopedThreadRef, title: string | null = null) => {
    const label = linkedEnvironments.get(thread.environmentId);
    const own = registry.get(environmentPresentations.presentationAtom(thread.environmentId));
    if (
      viaEnvironmentId !== null &&
      label !== undefined &&
      resolveLinkedThreadOpen({
        environmentId: thread.environmentId,
        viaEnvironmentId,
        own: own ? { connected: own.connection.phase === "connected" } : undefined,
        linked: true,
      }) === "linked"
    ) {
      const linked = { viaEnvironmentId, label };
      if (openFromOrchestrator)
        openFromOrchestrator(linkedThreadRouteParams(thread, linked, title));
      else openLinkedRead(thread, linked, title);
      return;
    }
    (openFromOrchestrator ?? openThread)({
      environmentId: String(thread.environmentId),
      threadId: String(thread.threadId),
    });
  };
}
