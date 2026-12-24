import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { claimThreadOpen } from "@t3tools/client-runtime/state/thread-search";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createRoutedArrivalDwell } from "@t3tools/client-runtime/jones/routed-arrival-dwell";
import { getPersonalThreadRoutedUnseen } from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  createThreadReadDwell,
  type ThreadVisitOutcome,
} from "@t3tools/client-runtime/jones/thread-read-dwell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { environmentCatalog } from "../../connection/catalog";
import { useUiStateStore } from "../../uiStateStore";
import { threadEnvironment } from "../../state/threads";
import { useThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { personalWorkstreamsController } from "../../state/workstreamsPersonal";

const threadViewFocused = () => document.visibilityState === "visible" && document.hasFocus();

// Keep the streaming watermark subscription in a leaf so ChatView can read the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  const serverThread = useThreadShell(props.threadRef);
  const threadKey = scopedThreadKey(props.threadRef);
  const { environmentId, threadId } = props.threadRef;
  const routedArrival = useAtomValue(personalWorkstreamsController.state, (state) =>
    getPersonalThreadRoutedUnseen(state, { environmentId, id: threadId }),
  );
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const localLastVisitedAt = useUiStateStore((store) => store.threadLastVisitedAtById[threadKey]);
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  // A rejected visit retries once a new session is up, behind the same dwell and unread rules.
  const sessionGeneration = useAtomValue(
    environmentCatalog.sessionGenerationAtom(props.threadRef.environmentId),
  );
  const openedThreadRef = useRef<string | null>(null);
  const shouldRecordOpenRef = useRef(false);
  const controllerRef = useRef<ReturnType<typeof createThreadReadDwell> | null>(null);
  const routedDwellRef = useRef<ReturnType<typeof createRoutedArrivalDwell> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the dwell controller and browser focus/visibility listeners for the mounted thread view.
  useEffect(() => {
    const controller = createThreadReadDwell();
    const routedDwell = createRoutedArrivalDwell();
    controllerRef.current = controller;
    routedDwellRef.current = routedDwell;
    const setVisible = (visible: boolean) => {
      controller.setVisible(visible);
      routedDwell.setVisible(visible);
    };
    const onVisibility = () => setVisible(threadViewFocused());
    const onBlur = () => setVisible(false);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    window.addEventListener("blur", onBlur);
    return () => {
      controller.dispose();
      controllerRef.current = null;
      routedDwell.dispose();
      routedDwellRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Record an open claim once the selected server thread becomes available after asynchronous loading.
  useEffect(() => {
    if (!serverThread || openedThreadRef.current === threadKey) return;
    openedThreadRef.current = threadKey;
    shouldRecordOpenRef.current = claimThreadOpen(
      serverThread.environmentId,
      serverThread.id,
      Date.now(),
    );
  }, [serverThread, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the dwell controller with committed thread watermarks and unread state.
  useEffect(() => {
    controllerRef.current?.update(
      serverThread === null
        ? null
        : {
            threadKey,
            updatedAt: serverThread.updatedAt,
            lastVisitedAt: resolveThreadLastVisitedAt(
              serverThread.lastVisitedAt,
              localLastVisitedAt,
            ),
            completedAt: serverThread.latestRun?.completedAt ?? null,
            visible: threadViewFocused(),
            sessionGeneration,
            onVisit: (visitedAt) => {
              if (serverThread.lastVisitedAt === undefined) {
                markThreadVisited(threadKey, visitedAt);
                return;
              }
              const opened = shouldRecordOpenRef.current;
              shouldRecordOpenRef.current = false;
              return visitThread({
                environmentId: serverThread.environmentId,
                input: {
                  threadId: serverThread.id,
                  visitedAt,
                  ...(opened ? { opened: true } : {}),
                },
              }).then((result): ThreadVisitOutcome => {
                if (!AsyncResult.isFailure(result)) return { accepted: true };
                if (!opened) return { accepted: false };
                // The server never recorded this open, so it rides on the retry.
                return {
                  accepted: false,
                  restore: () => {
                    shouldRecordOpenRef.current = true;
                  },
                };
              });
            },
          },
    );
  }, [
    localLastVisitedAt,
    markThreadVisited,
    serverThread,
    sessionGeneration,
    threadKey,
    visitThread,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Routed receipts have their own dwell even when the thread is already read.
  useEffect(() => {
    routedDwellRef.current?.update(
      routedArrival === null
        ? null
        : {
            arrivalKey: `${environmentId}:${threadId}:${routedArrival.workstreamId}:${routedArrival.revision}`,
            visible: threadViewFocused(),
            sessionGeneration,
            onAcknowledge: () =>
              personalWorkstreamsController.acknowledgeRouted([
                { environmentId, ...routedArrival },
              ]),
          },
    );
  }, [environmentId, routedArrival, sessionGeneration, threadId]);
  return null;
}
