import {
  answerDraftAsText,
  answerDraftHasContent,
  type AnswerDraftEntry,
  type AnswerSurface,
} from "@t3tools/client-runtime/jones/attention-notifications";

import type { AttentionTombstone } from "./AttentionNotificationDock";
import { draftKeyOf, type AttentionEntry } from "./attentionStack";

interface SeenRequest {
  readonly title: string;
  readonly threadKey: string;
  readonly text: string;
  readonly hasContent: boolean;
  readonly lease: AnswerSurface;
}

export interface TombstoneObservation {
  /** The surface doing the watching; only drafts it was editing leave a tombstone. */
  readonly surface: AnswerSurface;
  readonly entries: ReadonlyArray<AttentionEntry>;
  readonly drafts: ReadonlyMap<string, AnswerDraftEntry>;
  /** Every question still pending, including those on archived or snoozed threads. */
  readonly pendingRequestKeys: ReadonlySet<string>;
  /** Threads that exist, as `environment:thread`. */
  readonly threadKeys: ReadonlySet<string>;
  readonly answeredLocally: (key: string) => boolean;
}

export interface TombstoneTracker {
  /** Compares the requests now waiting with those seen before; a vanished one may leave a tombstone. */
  observe(observation: TombstoneObservation): void;
  dismiss(key: string): void;
  subscribe(listener: () => void): () => void;
  snapshot(): ReadonlyArray<AttentionTombstone>;
}

/**
 * Notices a request that was answered elsewhere while this window held an unsent draft for it,
 * and keeps the draft as a tombstone to copy. A thread that was archived, snoozed or went away
 * has not answered anything, and an answer this window sent is not "elsewhere".
 */
export function createTombstoneTracker(): TombstoneTracker {
  let seen = new Map<string, SeenRequest>();
  let tombstones: ReadonlyArray<AttentionTombstone> = [];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    observe: ({ surface, entries, drafts, pendingRequestKeys, threadKeys, answeredLocally }) => {
      const current = new Map<string, SeenRequest>();
      for (const entry of entries) {
        const draft = drafts.get(draftKeyOf(entry));
        current.set(entry.key, {
          title: entry.title,
          threadKey: `${entry.environmentId}:${entry.threadId ?? ""}`,
          text: answerDraftAsText(draft),
          hasContent: answerDraftHasContent(draft),
          lease: draft?.lease ?? "inline",
        });
      }
      const added: AttentionTombstone[] = [];
      for (const [key, prior] of seen) {
        if (current.has(key) || pendingRequestKeys.has(key)) continue;
        if (!prior.hasContent || prior.lease !== surface || answeredLocally(key)) continue;
        if (!threadKeys.has(prior.threadKey)) continue;
        if (tombstones.some((tombstone) => tombstone.key === key)) continue;
        added.push({ key, title: prior.title, text: prior.text });
      }
      seen = current;
      if (added.length === 0) return;
      tombstones = [...tombstones, ...added];
      emit();
    },
    dismiss: (key) => {
      if (!tombstones.some((tombstone) => tombstone.key === key)) return;
      tombstones = tombstones.filter((tombstone) => tombstone.key !== key);
      emit();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => tombstones,
  };
}
