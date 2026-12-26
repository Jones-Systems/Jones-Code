import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** Shorter pauses end before a waiting thread could act on being told. */
const RATE_LIMIT_NOTICE_AFTER_MS = 10 * 60_000;

interface Pause {
  readonly since: number;
  readonly retryAt: number | null;
  /** Watches already told about this pause. */
  readonly told: Set<string>;
}

/** One watch's notice about one pause. */
export interface DelayNotice {
  /** Call as it is sent, so no later pass sends a second one. */
  readonly sent: () => void;
  /** Call when it was not stored, so a later pass tells the watch after all. */
  readonly refused: () => void;
  /** Whether the pause it reports is still on. */
  readonly current: () => boolean;
}

/** The host's stated reset time, when the failure carries one. */
export function rateLimitRetryAt(cause: Cause.Cause<unknown>): number | undefined {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (typeof error !== "object" || error === null || !("retryAt" in error)) return undefined;
  return typeof error.retryAt === "number" && Number.isFinite(error.retryAt)
    ? error.retryAt
    : undefined;
}

/**
 * Tracks pull requests the watcher cannot read because the host is rate limiting it. A paused
 * read changes nothing on the watch, so without a notice a thread waiting on checks hears
 * nothing until the quota resets, and cannot tell a delayed watch from quiet CI. Each watch is
 * told once per pause. State is in memory: a restart may tell a watch again.
 */
export function makeRateLimitNotices(noticeAfterMs = RATE_LIMIT_NOTICE_AFTER_MS) {
  const pauses = new Map<string, Pause>();
  return {
    paused(groupKey: string, now: number, retryAt: number | undefined): void {
      const current = pauses.get(groupKey);
      pauses.set(groupKey, {
        since: current?.since ?? now,
        retryAt: retryAt ?? current?.retryAt ?? null,
        told: current?.told ?? new Set(),
      });
    },
    isPaused: (groupKey: string): boolean => pauses.has(groupKey),
    resumed(groupKey: string): void {
      pauses.delete(groupKey);
    },
    /** The notices for a group's watches not yet told about a pause old enough to report. */
    due(
      groupKey: string,
      watchKeys: ReadonlyArray<string>,
      now: number,
    ):
      | {
          readonly since: number;
          readonly retryAt: number | null;
          readonly notices: ReadonlyMap<string, DelayNotice>;
        }
      | undefined {
      const pause = pauses.get(groupKey);
      if (pause === undefined || now - pause.since < noticeAfterMs) return undefined;
      const untold = watchKeys.filter((key) => !pause.told.has(key));
      if (untold.length === 0) return undefined;
      const { since, retryAt, told } = pause;
      const notices = new Map(
        untold.map((key): readonly [string, DelayNotice] => [
          key,
          {
            sent: () => void told.add(key),
            refused: () => void told.delete(key),
            // Each read during a pause replaces its record but keeps this set.
            current: () => pauses.get(groupKey)?.told === told,
          },
        ]),
      );
      return { since, retryAt, notices };
    },
    retain(present: { readonly has: (groupKey: string) => boolean }): void {
      for (const key of pauses.keys()) if (!present.has(key)) pauses.delete(key);
    },
  };
}

export function rateLimitNoticeMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly since: number;
  readonly retryAt: number | null;
  readonly now: number;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const minutes = Math.max(1, Math.round((input.now - input.since) / 60_000));
  const reset =
    input.retryAt !== null && input.retryAt > input.now
      ? ` The host expects to allow reads again around ${DateTime.formatIso(DateTime.makeUnsafe(input.retryAt)).slice(11, 16)} UTC.`
      : "";
  return {
    text: [
      `T3 Code has not been able to read pull request #${input.number} (${input.url}) for ${minutes} minutes because the host is rate limiting this server's account.${reset}`,
      "Its checks may have changed or finished in that time without a wake. This PR stays linked and watched, and T3 Code reports its state once reads resume.",
      "Do not poll the host yourself to compensate: that spends the same quota and delays the watch further. If nothing else is ready, end your turn quietly.",
    ].join(" "),
    notification: {
      source: { kind: "monitor" },
      outcome: "updated",
      summary: `#${input.number}: watch delayed by host rate limit`,
    },
  };
}
