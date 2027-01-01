import { resolveThreadAttentionPill } from "@t3tools/shared/jones/threadAttention";
import {
  hasUnseenPermissionDenial,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadConnectionStatus } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListStatus,
  waitsOnlyOnUserAction,
} from "@t3tools/client-runtime/state/thread-status";
import { msg } from "gt-react";
import type {
  resolveThreadStatusPill as upstreamStatusPill,
  ThreadStatusPill,
} from "../../components/Sidebar.logic";

const THREAD_PILL_STYLES = {
  Failed: {
    colorClass: "text-red-600 dark:text-red-300/90",
    dotClass: "bg-red-500 dark:bg-red-300/90",
    pulse: false,
  },
  "Pending Approval": {
    colorClass: "text-amber-600 dark:text-amber-300/90",
    dotClass: "bg-amber-500 dark:bg-amber-300/90",
    pulse: false,
  },
  "Awaiting Input": {
    colorClass: "text-indigo-600 dark:text-indigo-300/90",
    dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
    pulse: false,
  },
  Working: {
    colorClass: "text-sky-600 dark:text-sky-300/80",
    dotClass: "bg-sky-500 dark:bg-sky-300/80",
    pulse: true,
  },
  Connecting: {
    colorClass: "text-sky-600 dark:text-sky-300/80",
    dotClass: "bg-sky-500 dark:bg-sky-300/80",
    pulse: true,
  },
  Waiting: {
    colorClass: "text-sidebar-muted-foreground",
    dotClass: "bg-sidebar-muted-foreground",
    pulse: false,
  },
  "Plan Ready": {
    colorClass: "text-violet-600 dark:text-violet-300/90",
    dotClass: "bg-violet-500 dark:bg-violet-300/90",
    pulse: false,
  },
  Completed: {
    colorClass: "text-emerald-600 dark:text-emerald-300/90",
    dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
    pulse: false,
  },
} as const;

export function resolveNavigationAttentionPill(
  input: Parameters<typeof upstreamStatusPill>[0],
): ThreadStatusPill | null {
  const { thread } = input;
  // Guest requests are an upstream extension to the Jones attention input.
  if (
    (thread.pendingGuestMessageCount ?? 0) > 0 &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    thread.pendingSubagentRequest == null
  )
    return {
      label: "Guest Request",
      colorClass: "text-guest-foreground",
      dotClass: "bg-guest",
      pulse: false,
    };
  const attention = resolveThreadAttentionPill(input);
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (
    connectionStatus !== null &&
    attention !== "Pending Approval" &&
    attention !== "Awaiting Input"
  ) {
    return {
      label:
        connectionStatus === "connecting"
          ? msg("Connecting")
          : connectionStatus === "reconnecting"
            ? msg("Reconnecting")
            : msg("Offline"),
      ...THREAD_PILL_STYLES.Waiting,
    };
  }
  if (
    thread.runtime?.status === "failed" &&
    resolveThreadListStatus({
      ...thread,
      pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
    }) === "limited"
  ) {
    return {
      label: msg({ context: "thread status: usage limited" })`Limited`,
      colorClass: "text-warning-foreground",
      dotClass: "bg-warning",
      pulse: false,
    };
  }
  const label =
    attention === "Working" &&
    thread.runtime?.status === "running" &&
    thread.blockedOnThreadWait === true
      ? "Waiting"
      : (attention === null || attention === "Completed" || attention === "Waiting") &&
          hasUnseenRunFailure(thread)
        ? "Failed"
        : attention;
  if (
    (label === null ||
      label === "Completed" ||
      label === "Plan Ready" ||
      (label === "Waiting" && thread.runtime?.status !== "running")) &&
    hasUnseenPermissionDenial(thread)
  ) {
    return { label: msg("Needs you"), ...THREAD_PILL_STYLES["Awaiting Input"] };
  }
  if (label === null) return null;
  // Input that only the user can finish, with no question to answer, reads as "Needs you".
  if (label === "Awaiting Input" && waitsOnlyOnUserAction(thread)) {
    return { label: msg("Needs you"), ...THREAD_PILL_STYLES[label] };
  }
  return { label, ...THREAD_PILL_STYLES[label] };
}
