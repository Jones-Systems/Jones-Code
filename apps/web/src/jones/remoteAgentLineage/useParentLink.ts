import { useNavigate, useRouter } from "@tanstack/react-router";
import { useRef } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useQuietThreadShell } from "../../state/entities";
import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { useEnvironment } from "../../state/environments";
import { threadTitlesRead } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../../components/ui/toast";
import { buildThreadRouteParams } from "../../threadRoutes";
import { resolveParentRef, type ParentSource } from "./model";

export function useParentLink(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  thread: ParentSource | null | undefined,
) {
  const target = resolveParentRef(environmentId, thread);
  // Keep the delegation-time title until this client sees the scoped parent itself.
  const shell = useQuietThreadShell(target?.ref ?? null);
  const environment = useEnvironment(target?.ref.environmentId ?? null);
  const source = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
  // A parent this client is not connected to opens read-only through the environment linking there.
  const parentEnvironmentId = target?.remote ? target.ref.environmentId : null;
  const linkedLabel = useLinkedEnvironments(
    parentEnvironmentId !== null && !connected && source?.connection.phase === "connected"
      ? environmentId
      : null,
    parentEnvironmentId ?? undefined,
  ).get(parentEnvironmentId ?? environmentId);
  const navigate = useNavigate();
  const router = useRouter();
  const readParent = useAtomCommand(threadTitlesRead);
  const opening = useRef(false);
  if (!target) return null;
  const environmentLabel = environment?.label ?? linkedLabel ?? target.fallbackLabel;
  const readsThroughLink = target.remote && !connected && linkedLabel !== undefined;
  const unavailableReason =
    target.remote && !connected && !readsThroughLink
      ? `Parent thread is on ${environmentLabel || "another environment"}. Connect to it to open the parent.`
      : undefined;
  const title = shell?.title || target.fallbackTitle;
  return {
    ...target,
    threadId: target.ref.threadId,
    title,
    ...(target.remote ? { environmentLabel } : {}),
    unavailableReason,
    ...(unavailableReason
      ? {}
      : {
          open: async () => {
            if (readsThroughLink) {
              openLinkedThreadRead({
                panelRef: scopeThreadRef(environmentId, threadId),
                target: {
                  viaEnvironmentId: environmentId,
                  environmentId: target.ref.environmentId,
                  threadId: target.ref.threadId,
                  label: environmentLabel,
                  title,
                },
                intent: "main",
                navigate,
              });
              return;
            }
            if (target.remote) {
              if (opening.current) return;
              opening.current = true;
              const location = router.latestLocation;
              const result = await readParent({
                environmentId: target.ref.environmentId,
                input: { threadIds: [target.ref.threadId] },
              });
              opening.current = false;
              // The parent can be absent from the local shell or deleted remotely.
              // A late answer must not pull the user back after navigation.
              if (router.latestLocation !== location) return;
              if (result._tag === "Failure") {
                toastManager.add({ type: "error", title: "Could not open the parent thread" });
                return;
              }
              if (result.value[target.ref.threadId] === undefined) {
                toastManager.add({ type: "info", title: "The parent thread was deleted" });
                return;
              }
            }
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(target.ref),
            });
          },
        }),
  };
}
