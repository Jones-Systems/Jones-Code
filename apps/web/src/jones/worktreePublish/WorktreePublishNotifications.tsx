import { Link } from "@tanstack/react-router";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WORKTREE_PUBLISH_VERSION } from "@t3tools/contracts/jones/worktreePublish";
import { T, useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { toastManager } from "~/components/ui/toast";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { worktreePublishApi } from "./api";

export function WorktreePublishNotifications() {
  const { environments } = useEnvironments();
  return environments.map((environment) => (
    <EnvironmentWorktreePublishNotifications
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={environment.displayLabel}
    />
  ));
}

function EnvironmentWorktreePublishNotifications({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const supported =
    environment?.serverConfig?.environment.capabilities.worktreePublishVersion ===
    WORKTREE_PUBLISH_VERSION;
  const hasWriteScope = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const enabled = supported && hasWriteScope;

  const toastIdRef = useRef<string | null>(null);
  const lastPendingCountRef = useRef<number>(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Maintain a live notification toast for pending worktree publish requests on this environment.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();

    const closeToast = () => {
      if (toastIdRef.current !== null) {
        toastManager.close(toastIdRef.current);
        toastIdRef.current = null;
      }
    };

    const run = async () => {
      let revision: number | undefined;
      while (!controller.signal.aborted) {
        try {
          const next = await worktreePublishApi.listRequests(environmentId, {
            ...(revision === undefined ? {} : { afterRevision: revision, waitMs: 20_000 }),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          revision = next.revision;
          const pending = next.pendingCount;
          if (pending > 0 && pending !== lastPendingCountRef.current) {
            closeToast();
            const toastId = toastManager.add({
              timeout: 0,
              onClose: () => {
                if (toastIdRef.current === toastId) toastIdRef.current = null;
              },
              type: "info",
              title:
                pending === 1
                  ? gt`Worktree publish request on ${{ label }}`
                  : gt`${{ pending }} worktree publish requests on ${{ label }}`,
              description: (
                <span className="flex flex-col gap-1 text-xs">
                  <span>
                    <T>A linked environment requested branch or WIP snapshot publication.</T>
                  </span>
                  <Link
                    to="/requests"
                    className="w-fit font-medium text-foreground underline underline-offset-4"
                  >
                    <T>Review in Requests</T>
                  </Link>
                </span>
              ),
            });
            toastIdRef.current = toastId;
          } else if (pending === 0) {
            closeToast();
          }
          lastPendingCountRef.current = pending;
        } catch {
          if (controller.signal.aborted) return;
          await new Promise((resolve) => setTimeout(resolve, 6_000));
        }
      }
    };

    void run();
    return () => {
      controller.abort();
      // An alert that a lost connection takes down returns with it; a dismissed one does not.
      if (toastIdRef.current !== null) lastPendingCountRef.current = 0;
      closeToast();
    };
  }, [enabled, environmentId, gt, label]);

  return null;
}
