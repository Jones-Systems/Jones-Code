import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { use } from "react";

import { OrchestratorThreadLinkContext } from "../../jones/mobileOrchestrator/directThreadNavigation";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { linkedThreadRouteParams } from "./linkedThreadRoute";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/**
 * Opens a thread that a link or chip in `viaEnvironmentId` points at: in place when this app is
 * connected to its environment, else read-only through `viaEnvironmentId`'s link to it.
 */
export function useOpenThreadLink(viaEnvironmentId: EnvironmentId | null) {
  const openFromOrchestrator = use(OrchestratorThreadLinkContext);
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const linkedEnvironments = useLinkedEnvironments(viaEnvironmentId);
  const { presentationById } = useEnvironments();
  return (thread: ScopedThreadRef, title: string | null = null) => {
    const label = linkedEnvironments.get(thread.environmentId);
    const own = presentationById.get(thread.environmentId);
    if (
      viaEnvironmentId !== null &&
      label !== undefined &&
      resolveLinkedThreadOpen({
        environmentId: thread.environmentId,
        viaEnvironmentId,
        own: own && { connected: own.connection.phase === "connected" },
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
