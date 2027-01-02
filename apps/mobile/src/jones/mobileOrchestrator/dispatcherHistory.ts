import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";

export interface DispatcherHistorySession {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly threadCreatedAt: string | null;
  readonly retiredAt: string | null;
}

const dateFormattersByLocale = new Map<string, Intl.DateTimeFormat>();

function getHistoryDateFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = dateFormattersByLocale.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    dateFormattersByLocale.set(locale, formatter);
  }
  return formatter;
}

function normalizeTitle(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Collects every Dispatcher thread ID for a slot that should stay out of ordinary
 * thread lists when not searching: the active binding, every retired thread in
 * `slot.history`, and `slot.previousThreadId` (fallback for older servers without `history`).
 */
export function collectDispatcherSlotThreadIds(
  slot: DispatcherSlotState | undefined,
): readonly ThreadId[] {
  if (!slot) return [];
  const ids = new Set<ThreadId>();
  if (slot.binding?.threadId !== undefined) {
    ids.add(slot.binding.threadId);
  }
  for (const entry of slot.history ?? []) {
    ids.add(entry.threadId);
  }
  if (slot.previousThreadId !== null) {
    ids.add(slot.previousThreadId);
  }
  return [...ids];
}

export function isActiveBoundDispatcherThread(
  slot: DispatcherSlotState | undefined,
  threadId: ThreadId,
): boolean {
  return slot?.binding?.threadId === threadId;
}

/**
 * Resolves the retired Dispatcher sessions for a single host, newest first.
 * Every session is strictly scoped to `environmentId`, excludes the active bound
 * thread, deduplicates by `threadId`, and falls back to `slot.previousThreadId`
 * when talking to an older server that does not send `slot.history`.
 */
export function resolveDispatcherHistorySessions(
  environmentId: EnvironmentId,
  slot: DispatcherSlotState | undefined,
  resolveThreadTitle?: (ref: ScopedThreadRef) => string | undefined,
): readonly DispatcherHistorySession[] {
  if (!slot) return [];
  const seen = new Set<ThreadId>();
  if (slot.binding?.threadId !== undefined) {
    seen.add(slot.binding.threadId);
  }
  const sessions: DispatcherHistorySession[] = [];

  for (const entry of slot.history ?? []) {
    if (seen.has(entry.threadId)) continue;
    seen.add(entry.threadId);
    const title =
      normalizeTitle(entry.title) ??
      normalizeTitle(resolveThreadTitle?.({ environmentId, threadId: entry.threadId }));
    sessions.push({
      environmentId,
      threadId: entry.threadId,
      title,
      threadCreatedAt: entry.threadCreatedAt,
      retiredAt: entry.retiredAt ?? null,
    });
  }

  if (slot.previousThreadId !== null && !seen.has(slot.previousThreadId)) {
    seen.add(slot.previousThreadId);
    const title = normalizeTitle(
      resolveThreadTitle?.({ environmentId, threadId: slot.previousThreadId }),
    );
    sessions.push({
      environmentId,
      threadId: slot.previousThreadId,
      title,
      threadCreatedAt: null,
      retiredAt: null,
    });
  }

  return sessions;
}

export function dispatcherHistorySessionDateIso(session: DispatcherHistorySession): string | null {
  return session.retiredAt ?? session.threadCreatedAt;
}

export function formatDispatcherHistoryDate(iso: string | null, locale: string): string | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return getHistoryDateFormatter(locale).format(parsed);
}
