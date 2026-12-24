import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { suppressThreadReadDwell } from "@t3tools/client-runtime/jones/thread-read-dwell";
import { readEnvironmentSupportsVisitedTracking, readThreadShell } from "../../state/entities";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";

export function useMarkThreadUnread() {
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  const m = useMessages();
  return (target: ScopedThreadRef) => {
    suppressThreadReadDwell(scopedThreadKey(target));
    if (readEnvironmentSupportsVisitedTracking(target.environmentId)) {
      // The server refuses a read-only client, whose row must not change and then go back.
      if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
      void markThreadUnreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }).then((result) => {
        if (result._tag === "Success") return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not mark thread unread")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      });
      return;
    }
    const thread = readThreadShell(target);
    markThreadUnreadLocal(scopedThreadKey(target), thread?.latestRun?.completedAt);
  };
}
