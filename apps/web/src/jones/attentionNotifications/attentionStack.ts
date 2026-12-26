import type { AnswerSurface } from "@t3tools/client-runtime/jones/attention-notifications";
import {
  answerDraftKey,
  dismissedNotificationKey,
} from "@t3tools/client-runtime/jones/attention-notifications";
import type { DestructiveBatchView } from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  AttentionInboxItem,
  AttentionInboxStartFailureItem,
} from "@t3tools/contracts/jones/attentionInbox";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";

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
      /** The server's hold the batch shows, which an answer names by id and revision. */
      readonly hold?: DestructiveGuardHold | undefined;
    }
  | {
      /** The user's saved answer, whose run failed before the agent began. */
      readonly kind: "start_failure";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      /** The run that failed, so a later failure in the same thread is a new entry. */
      readonly requestId: string;
      readonly title: string;
      readonly projectId: ProjectId | null;
      readonly waitingSince: string | null;
      readonly delivery: AttentionInboxStartFailureItem["delivery"];
      readonly reason?: string | undefined;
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

/**
 * Whether an environment's inbox may still bring entries this client cannot see yet, such as right
 * after a reload or while reconnecting. An entry missing from it then has not been resolved.
 */
export function inboxIsAwaited(environment: {
  readonly connected: boolean;
  /** Undefined until the server's capabilities arrive. */
  readonly offersInbox: boolean | undefined;
  readonly hasInbox: boolean;
}): boolean {
  return !environment.hasInbox && !(environment.connected && environment.offersInbox === false);
}

/** What the inbox mapping reads about an item's thread, when this client has its shell. */
export interface InboxThreadContext {
  readonly title: string;
  readonly projectId: ProjectId | null;
  readonly archived: boolean;
  readonly snoozed: boolean;
}

export interface InboxEntryContext {
  readonly threadOf: (environmentId: string, threadId: string) => InboxThreadContext | undefined;
  readonly untitled: string;
  /** Whether the item's environment accepts `guardHold.*`; holds from one that does not are left out. */
  readonly acceptsGuardHolds: (environmentId: string) => boolean;
  /** The hold to show for the inbox's copy, or null to leave it out (answered here already). */
  readonly holdOf: (key: string, hold: DestructiveGuardHold) => DestructiveGuardHold | null;
  readonly batchOf: (hold: DestructiveGuardHold) => DestructiveBatchView;
}

export function guardAttentionEntry(
  hold: DestructiveGuardHold,
  batch: DestructiveBatchView,
  title: string,
  projectId: ProjectId | null,
) {
  return {
    kind: "destructive" as const,
    key: dismissedNotificationKey(hold.environmentId, hold.holdId),
    environmentId: hold.environmentId,
    threadId: hold.threadId,
    requestId: hold.holdId,
    title,
    projectId,
    waitingSince: hold.createdAt,
    batch,
    hold,
  };
}

/**
 * A server inbox's items as stack entries: questions as input entries, guard holds as destructive
 * entries, answers whose agent did not start as their own. Tool approvals and secret requests keep
 * their own surfaces in the thread. A snoozed thread's items are left out as they are from shells;
 * its guard hold is not, since the hold blocks destructive work until someone answers it.
 */
export function deriveInboxEntries(
  items: ReadonlyArray<AttentionInboxItem>,
  context: InboxEntryContext,
): ReadonlyArray<AttentionEntry> {
  const entries: AttentionEntry[] = [];
  for (const item of items) {
    const thread = context.threadOf(item.environmentId, item.threadId);
    if (thread?.archived === true) continue;
    const title =
      thread !== undefined && thread.title.trim().length > 0
        ? thread.title
        : item.threadTitle.trim().length > 0
          ? item.threadTitle
          : context.untitled;
    const projectId = thread?.projectId ?? item.projectId;
    if (item.kind === "user_input") {
      if (thread?.snoozed === true) continue;
      entries.push({
        kind: "input",
        key: dismissedNotificationKey(item.environmentId, item.requestId),
        environmentId: item.environmentId,
        threadId: item.threadId,
        requestId: item.requestId,
        title,
        projectId,
        waitingSince: item.createdAt,
      });
      continue;
    }
    if (item.kind === "start_failure") {
      if (thread?.snoozed === true) continue;
      entries.push({
        kind: "start_failure",
        key: dismissedNotificationKey(item.environmentId, item.runId),
        environmentId: item.environmentId,
        threadId: item.threadId,
        requestId: item.runId,
        title,
        projectId,
        waitingSince: item.createdAt,
        delivery: item.delivery,
        reason: item.reason,
      });
      continue;
    }
    if (item.kind !== "guard_hold" || !context.acceptsGuardHolds(item.environmentId)) continue;
    const key = dismissedNotificationKey(item.environmentId, item.hold.holdId);
    const hold = context.holdOf(key, item.hold);
    if (hold === null) continue;
    entries.push(guardAttentionEntry(hold, context.batchOf(hold), title, projectId));
  }
  return entries;
}

/**
 * The whole stack across environments: an environment with a server inbox is read from it alone;
 * every other environment (an older server, or one whose inbox has not arrived) falls back to
 * the questions its thread shells show.
 */
export function deriveAttentionEntries(input: {
  readonly threads: ReadonlyArray<AttentionThreadInput>;
  readonly inboxes: ReadonlyMap<string, { readonly items: ReadonlyArray<AttentionInboxItem> }>;
  readonly context: InboxEntryContext;
}): ReadonlyArray<AttentionEntry> {
  return [
    ...deriveInputEntries(
      input.threads.filter((thread) => !input.inboxes.has(thread.environmentId)),
    ),
    ...[...input.inboxes.values()].flatMap((inbox) =>
      deriveInboxEntries(inbox.items, input.context),
    ),
  ];
}

function compareAttentionEntryPriority(left: AttentionEntry, right: AttentionEntry): number {
  const byKind = Number(right.kind === "destructive") - Number(left.kind === "destructive");
  if (byKind !== 0) return byKind;
  const leftAt = left.waitingSince ?? "";
  const rightAt = right.waitingSince ?? "";
  return leftAt === rightAt ? 0 : leftAt < rightAt ? -1 : 1;
}

/** Destructive holds first, then whoever has waited longest. Stable for equal waits. */
export function orderAttentionEntries(
  entries: ReadonlyArray<AttentionEntry>,
): ReadonlyArray<AttentionEntry> {
  return entries
    .map((entry, index) => ({ entry, index }))
    .toSorted((left, right) => {
      const priority = compareAttentionEntryPriority(left.entry, right.entry);
      return priority !== 0 ? priority : left.index - right.index;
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
 * panel, and the open thread's own entries. The pop-out shows exactly the requests sent to it,
 * even for the open thread.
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
 * Keeps the user's current entry while it is waiting so arrivals never steal focus. When it
 * leaves, advances to the next newer entry; only when none remain does it fall back to the most
 * recent prior entry (or the first entry when there is no known prior choice).
 */
export function selectAttentionEntry(
  entries: ReadonlyArray<AttentionEntry>,
  preferredKey: string | null,
  previousEntries: ReadonlyArray<AttentionEntry> = [],
): AttentionEntry | null {
  if (entries.length === 0) return null;
  if (preferredKey === null) return entries[0] ?? null;
  const current = entries.find((entry) => entry.key === preferredKey);
  if (current !== undefined) return current;

  const previousIndex = previousEntries.findIndex((entry) => entry.key === preferredKey);
  if (previousIndex < 0) return entries[0] ?? null;
  const previousEntry = previousEntries[previousIndex]!;
  const previousIndexByKey = new Map(previousEntries.map((entry, index) => [entry.key, index]));

  const nextNewer = entries.find((entry) => {
    const oldIndex = previousIndexByKey.get(entry.key);
    if (oldIndex !== undefined) return oldIndex > previousIndex;
    return compareAttentionEntryPriority(entry, previousEntry) >= 0;
  });
  return nextNewer ?? entries.at(-1) ?? null;
}

export function attentionKeysOf(entries: ReadonlyArray<AttentionEntry>): ReadonlySet<string> {
  return new Set(entries.map((entry) => entry.key));
}

export function guardDraftVersionPrefix(hold: DestructiveGuardHold) {
  // Reserve the empty thread segment so a provider's question ID cannot collide.
  return answerDraftKey(
    hold.environmentId,
    "",
    `guard:${encodeURIComponent(hold.threadId)}:${hold.holdId}:`,
  );
}

export function isGuardDraftKey(key: string) {
  return key.startsWith("::guard:", key.indexOf(":"));
}

/** A pop-out window gets the lease before it has necessarily seen this thread. */
export function guardDraftThread(key: string) {
  if (!isGuardDraftKey(key)) return undefined;
  const [environment, , , thread] = key.split(":");
  if (!environment || !thread) return undefined;
  try {
    return {
      environmentId: EnvironmentId.make(environment),
      threadId: ThreadId.make(decodeURIComponent(thread)),
    };
  } catch {
    return undefined;
  }
}

export function guardDraftKey(hold: DestructiveGuardHold) {
  return `${guardDraftVersionPrefix(hold)}${hold.revision}`;
}

/** The key of the answer draft for an entry's request. */
export function draftKeyOf(entry: AttentionEntry): string {
  if (entry.kind === "destructive" && entry.hold !== undefined) {
    return guardDraftKey(entry.hold);
  }
  return answerDraftKey(entry.environmentId, entry.threadId ?? "", entry.requestId);
}
