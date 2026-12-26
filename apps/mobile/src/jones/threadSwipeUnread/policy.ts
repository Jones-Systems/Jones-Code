import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { threadCanArchive } from "../../features/home/threadArchive";

type UnreadShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "archivedAt" | "deletedAt" | "latestRun" | "lastVisitedAt" | "runtime"
>;

export function canMarkThreadUnread(thread: UnreadShell, canOperate: boolean): boolean {
  const run = thread.latestRun;
  return (
    canOperate &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    threadCanArchive(thread.runtime) &&
    run != null &&
    Number.isFinite(Date.parse(run.completedAt ?? "")) &&
    run.status !== "interrupted" &&
    run.status !== "cancelled"
  );
}

export function createMarkUnreadCommit() {
  const pending = new Set<string>();
  return (input: {
    readonly target: ScopedThreadRef;
    readonly currentTarget: ScopedThreadRef | null;
    readonly readLive: (target: ScopedThreadRef) => {
      readonly thread: UnreadShell | null;
      readonly canOperate: boolean;
    };
    readonly dispatch: (target: ScopedThreadRef) => Promise<unknown>;
  }): boolean => {
    const { target, currentTarget } = input;
    if (target !== currentTarget) return false;
    const key = JSON.stringify([target.environmentId, target.threadId]);
    if (pending.has(key)) return false;

    const { thread, canOperate } = input.readLive(target);
    if (
      thread === null ||
      thread.environmentId !== target.environmentId ||
      thread.id !== target.threadId ||
      !canMarkThreadUnread(thread, canOperate) ||
      hasUnseenCompletion(thread)
    ) {
      return false;
    }

    pending.add(key);
    const clear = () => pending.delete(key);
    try {
      void input.dispatch(target).then(clear, clear);
    } catch (error) {
      clear();
      throw error;
    }
    return true;
  };
}
