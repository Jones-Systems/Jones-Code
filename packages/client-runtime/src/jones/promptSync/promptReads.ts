// @effect-diagnostics globalTimers:off - Release follow-up reads use the lane clock's timers.
import {
  alwaysVisible,
  browserReadLaneClock,
  ReadLane,
  type ReadFailureKind,
  type ReadLaneClock,
  type ReadLaneVisibility,
} from "./readLane.ts";

/**
 * One environment's Prompts reads, each on its own lane, so a slow or refused source never
 * delays another: pending drafts, recent prompts, and the thread registry and workstream labels
 * that only titles and corrections use. Shared by every view of the environment and kept only in
 * memory.
 */

export const PENDING_READ_INTERVAL_MS = 3_000;
export const RECENT_READ_INTERVAL_MS = 10_000;
export const LABEL_READ_INTERVAL_MS = 10_000;
/** A refused pending or recent read (not configured, forbidden, missing route) waits this long. */
const REFUSED_PROMPT_RETRY_MS = 30_000;
/** Refused registry or label reads wait longer: only titles and corrections use them. */
export const REFUSED_LABEL_RETRY_MS = 5 * 60_000;
/**
 * After a release, recent prompts are read at once and again after these delays, so delivery
 * evidence (a Dispatcher receipt or a queue link) appears without waiting a full interval.
 */
export const RELEASE_FOLLOW_UP_MS: readonly number[] = [3_000, 6_000];
/** A follow-up is skipped when a read ended this recently or is still running. */
const FOLLOW_UP_MIN_AGE_MS = 1_500;

const REFUSED_TAGS: ReadonlySet<string> = new Set([
  "VoiceReviewNotConfiguredError",
  "VoiceReviewForbiddenError",
  "VoiceReviewNotFoundError",
]);

/** Refusals cannot clear by retrying soon; anything else (timeout, broker error) can. */
export function classifyPromptReadFailure(error: unknown): ReadFailureKind {
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    REFUSED_TAGS.has(error._tag)
    ? "refused"
    : "transient";
}

export interface PromptReadSources<Pending, Recent, Registry, Workstreams> {
  readonly pending: () => Promise<Pending>;
  readonly recent: () => Promise<Recent>;
  readonly registry: () => Promise<Registry>;
  readonly workstreams: () => Promise<Workstreams>;
}

export interface PromptReadOptions {
  readonly clock?: ReadLaneClock;
  readonly visibility?: ReadLaneVisibility;
  readonly idleTtlMs?: number;
}

export interface PromptReads<Pending, Recent, Registry, Workstreams> {
  readonly pending: ReadLane<Pending>;
  readonly recent: ReadLane<Recent>;
  readonly registry: ReadLane<Registry>;
  readonly workstreams: ReadLane<Workstreams>;
  /**
   * Reads recent prompts now and briefly follows up after a release. Resolves with the first
   * read, which started at or after this call. Only reads: it never repeats the release.
   */
  readonly followRelease: () => Promise<void>;
  readonly dispose: () => void;
}

export function createPromptReads<Pending, Recent, Registry, Workstreams>(
  sources: PromptReadSources<Pending, Recent, Registry, Workstreams>,
  options: PromptReadOptions = {},
): PromptReads<Pending, Recent, Registry, Workstreams> {
  const clock = options.clock ?? browserReadLaneClock;
  const visibility = options.visibility ?? alwaysVisible;
  const shared = {
    classify: classifyPromptReadFailure,
    clock,
    visibility,
    ...(options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }),
  };
  const pending = new ReadLane({
    ...shared,
    read: sources.pending,
    intervalMs: PENDING_READ_INTERVAL_MS,
    refusedRetryMs: REFUSED_PROMPT_RETRY_MS,
  });
  const recent = new ReadLane({
    ...shared,
    read: sources.recent,
    intervalMs: RECENT_READ_INTERVAL_MS,
    refusedRetryMs: REFUSED_PROMPT_RETRY_MS,
  });
  const registry = new ReadLane({
    ...shared,
    read: sources.registry,
    intervalMs: LABEL_READ_INTERVAL_MS,
    refusedRetryMs: REFUSED_LABEL_RETRY_MS,
  });
  const workstreams = new ReadLane({
    ...shared,
    read: sources.workstreams,
    intervalMs: LABEL_READ_INTERVAL_MS,
    refusedRetryMs: REFUSED_LABEL_RETRY_MS,
  });
  let followUps: unknown[] = [];
  const cancelFollowUps = () => {
    for (const handle of followUps) clock.clearTimeout(handle);
    followUps = [];
  };
  const followUp = () => {
    // Nobody is looking, the view is hidden, or the source refused: the cadence takes over.
    if (!recent.active || !visibility.visible() || recent.holding) return;
    void recent.read({ maxAgeMs: FOLLOW_UP_MIN_AGE_MS }).catch(() => undefined);
  };
  return {
    pending,
    recent,
    registry,
    workstreams,
    followRelease: () => {
      cancelFollowUps();
      followUps = RELEASE_FOLLOW_UP_MS.map((delay) => clock.setTimeout(followUp, delay));
      return recent.refresh().then(() => undefined);
    },
    dispose: () => {
      cancelFollowUps();
      pending.dispose();
      recent.dispose();
      registry.dispose();
      workstreams.dispose();
    },
  };
}
