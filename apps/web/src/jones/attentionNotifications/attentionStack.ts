import type { AnswerSurface } from "@t3tools/client-runtime/jones/attention-notifications";
import {
  answerDraftKey,
  dismissedNotificationKey,
} from "@t3tools/client-runtime/jones/attention-notifications";
import type { DestructiveBatchView } from "@t3tools/client-runtime/jones/attention-notifications";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

/** One thing waiting for the user in the notification stack. */
export type AttentionEntry =
  | {
      readonly kind: "input";
      /** The hide-from-stack key: environment and request. */
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly requestId: string;
      readonly title: string;
      readonly projectId: ProjectId | null;
      readonly waitingSince: string | null;
    }
  | {
      readonly kind: "destructive";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId | null;
      readonly requestId: string;
      readonly title: string;
      readonly projectId: ProjectId | null;
      readonly waitingSince: string | null;
      readonly batch: DestructiveBatchView;
    };

/** The slice of a thread shell the stack reads, already resolved for pending requests. */
export interface AttentionThreadInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId | null;
  /** The kind of request the thread is blocked on, and its id; a subagent's request has no id. */
  readonly request: "approval" | "input" | null;
  readonly requestId: string | null;
  readonly waitingSince: string | null;
  readonly archived: boolean;
  readonly snoozed: boolean;
}

/** A thread blocked on a question the user can answer, as an input entry. Everything else is left out. */
export function deriveInputEntries(
  threads: ReadonlyArray<AttentionThreadInput>,
): ReadonlyArray<AttentionEntry> {
  const entries: AttentionEntry[] = [];
  for (const thread of threads) {
    if (thread.request !== "input" || thread.requestId === null) continue;
    if (thread.archived || thread.snoozed) continue;
    entries.push({
      kind: "input",
      key: dismissedNotificationKey(thread.environmentId, thread.requestId),
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      requestId: thread.requestId,
      title: thread.title,
      projectId: thread.projectId,
      waitingSince: thread.waitingSince,
    });
  }
  return entries;
}

/** Destructive holds first, then whoever has waited longest. Stable for equal waits. */
export function orderAttentionEntries(
  entries: ReadonlyArray<AttentionEntry>,
): ReadonlyArray<AttentionEntry> {
  return entries
    .map((entry, index) => ({ entry, index }))
    .toSorted((left, right) => {
      if (left.entry.kind !== right.entry.kind) return left.entry.kind === "destructive" ? -1 : 1;
      const leftAt = left.entry.waitingSince ?? "";
      const rightAt = right.entry.waitingSince ?? "";
      return leftAt === rightAt ? left.index - right.index : leftAt < rightAt ? -1 : 1;
    })
    .map(({ entry }) => entry);
}

export interface AttentionVisibilityInput {
  readonly entries: ReadonlyArray<AttentionEntry>;
  readonly dismissedKeys: ReadonlySet<string>;
  /** The thread open in this window, if any. */
  readonly activeThread: { readonly environmentId: string; readonly threadId: string } | null;
  /** Which surface currently holds each input request's editing lease. */
  readonly leaseOf: (entry: AttentionEntry) => AnswerSurface | undefined;
  /** `dock` is the floating notification stack; `popout` is the pop-out panel. */
  readonly surface: "dock" | "popout";
}

/**
 * What one surface shows. The dock leaves out requests the user hid, requests popped out to the
 * panel, and the open thread's own request (its inline composer already asks it). The pop-out
 * panel shows exactly the requests popped out to it, even for the open thread.
 */
export function visibleAttentionEntries(
  input: AttentionVisibilityInput,
): ReadonlyArray<AttentionEntry> {
  const visible = input.entries.filter((entry) => {
    const poppedOut = input.leaseOf(entry) === "popout";
    if (input.surface === "popout") return poppedOut;
    if (poppedOut || input.dismissedKeys.has(entry.key)) return false;
    return !(
      input.activeThread !== null &&
      entry.threadId !== null &&
      input.activeThread.environmentId === entry.environmentId &&
      input.activeThread.threadId === entry.threadId
    );
  });
  return orderAttentionEntries(visible);
}

/**
 * Which entry a surface shows. Keeps the user's choice, or the card they are working in, while it
 * is still waiting; otherwise the first one. A new arrival never takes the card away from someone
 * who is typing: the choice only moves when its own entry leaves.
 */
export function selectAttentionEntry(
  entries: ReadonlyArray<AttentionEntry>,
  preferredKey: string | null,
): AttentionEntry | null {
  return entries.find((entry) => entry.key === preferredKey) ?? entries[0] ?? null;
}

export function attentionKeysOf(entries: ReadonlyArray<AttentionEntry>): ReadonlySet<string> {
  return new Set(entries.map((entry) => entry.key));
}

/** The key of the answer draft for an entry's request. */
export function draftKeyOf(entry: AttentionEntry): string {
  return answerDraftKey(entry.environmentId, entry.threadId ?? "", entry.requestId);
}
