import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TripwireCalmWait,
  TripwireKind,
  tripwireLevelFor,
  type EvaluateTripwiresInput,
  type ProgressTripwire,
  type TripwireAdvance,
  type TripwireAgentMessage,
  type TripwireBasis,
  type TripwireCheckRun,
  type TripwireDelegationAdmission,
  type TripwirePauseSpan,
  type TripwireRunSpan,
  type TripwireThreadObservations,
  type TripwireWaitSpan,
} from "@t3tools/contracts/jones/progressTripwire";
import * as DateTime from "effect/DateTime";

/**
 * Thresholds and clocks for the four tripwires. Each opens at its threshold and is advised one
 * short of it. TW-3 counts whole active intervals, so it opens after `threshold *
 * intervalMinutes` of active runtime without an advance.
 */
export interface TripwireConfig {
  readonly ciReviewStreak: { readonly threshold: number };
  readonly redelegation: { readonly threshold: number; readonly windowMinutes: number };
  readonly stalledAdvance: { readonly threshold: number; readonly intervalMinutes: number };
  readonly messageCycle: { readonly threshold: number };
}

export const DEFAULT_TRIPWIRE_CONFIG: TripwireConfig = {
  ciReviewStreak: { threshold: 3 },
  redelegation: { threshold: 3, windowMinutes: 24 * 60 },
  stalledAdvance: { threshold: 3, intervalMinutes: 20 },
  messageCycle: { threshold: 3 },
};

export const ACTIVE_CLOCK_SUBJECT_KEY = "active_clock";
export const pullRequestSubjectKey = (pullRequestId: string) => `pr:${pullRequestId}`;
export const scopeSubjectKey = (scopeKey: string) => `scope:${scopeKey}`;
export const peerSubjectKey = (peerThreadId: string) => `peer:${peerThreadId}`;

const MINUTE_MS = 60_000;
const KIND_ORDER = new Map(TripwireKind.literals.map((kind, index) => [kind, index]));
const CALM_WAITS: ReadonlySet<string> = new Set(TripwireCalmWait.literals);
// Ties at one instant put a green last, so a green observed together with a red clears.
const STATE_RANK = { unknown: 0, missing: 1, pending: 2, failure: 3, success: 4 } as const;

// A zone is required: a bare local time would mean a different instant on each host.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

const formatInstant = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

const parseInstant = (value: string | null | undefined): number | null => {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return null;
  const date = value.slice(0, 10);
  const dayMs = Date.parse(date);
  // The runtime rolls an impossible day, such as 30 February, into the next month.
  if (!Number.isFinite(dayMs) || formatInstant(dayMs).slice(0, 10) !== date) return null;
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? epochMs : null;
};

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const both = (left: TripwireBasis, right: TripwireBasis): TripwireBasis =>
  left === "observed" && right === "observed" ? "observed" : "unknown";

const positiveOr = (value: number, fallback: number, minimum: number) =>
  Number.isFinite(value) && value >= minimum ? value : fallback;

const resolveConfig = (config: TripwireConfig): TripwireConfig => {
  const threshold = (value: number, fallback: number) => Math.floor(positiveOr(value, fallback, 1));
  return {
    ciReviewStreak: {
      threshold: threshold(
        config.ciReviewStreak.threshold,
        DEFAULT_TRIPWIRE_CONFIG.ciReviewStreak.threshold,
      ),
    },
    redelegation: {
      threshold: threshold(
        config.redelegation.threshold,
        DEFAULT_TRIPWIRE_CONFIG.redelegation.threshold,
      ),
      windowMinutes: positiveOr(
        config.redelegation.windowMinutes,
        DEFAULT_TRIPWIRE_CONFIG.redelegation.windowMinutes,
        Number.MIN_VALUE,
      ),
    },
    stalledAdvance: {
      threshold: threshold(
        config.stalledAdvance.threshold,
        DEFAULT_TRIPWIRE_CONFIG.stalledAdvance.threshold,
      ),
      intervalMinutes: positiveOr(
        config.stalledAdvance.intervalMinutes,
        DEFAULT_TRIPWIRE_CONFIG.stalledAdvance.intervalMinutes,
        Number.MIN_VALUE,
      ),
    },
    messageCycle: {
      threshold: threshold(
        config.messageCycle.threshold,
        DEFAULT_TRIPWIRE_CONFIG.messageCycle.threshold,
      ),
    },
  };
};

interface Section<A> {
  readonly basis: TripwireBasis;
  readonly items: ReadonlyArray<A>;
}

interface RuntimeSection {
  readonly basis: TripwireBasis;
  readonly runs: ReadonlyArray<TripwireRunSpan>;
  readonly waits: ReadonlyArray<TripwireWaitSpan>;
  readonly pauses: ReadonlyArray<TripwirePauseSpan>;
}

/** Everything reported for one thread, with repeated reports of a section merged. */
interface ThreadView {
  readonly threadId: ThreadId;
  advances: Section<TripwireAdvance> | null;
  readonly pullRequests: Map<string, Section<TripwireCheckRun>>;
  delegations: Section<TripwireDelegationAdmission> | null;
  runtime: RuntimeSection | null;
  agentMessages: Section<TripwireAgentMessage> | null;
}

const merge = <A>(
  previous: Section<A> | null,
  basis: TripwireBasis,
  items: ReadonlyArray<A>,
): Section<A> =>
  previous === null
    ? { basis, items }
    : { basis: both(previous.basis, basis), items: [...previous.items, ...items] };

const viewThreads = (threads: ReadonlyArray<TripwireThreadObservations>) => {
  const views = new Map<string, ThreadView>();
  for (const thread of threads) {
    let view = views.get(thread.threadId);
    if (view === undefined) {
      view = {
        threadId: thread.threadId,
        advances: null,
        pullRequests: new Map(),
        delegations: null,
        runtime: null,
        agentMessages: null,
      };
      views.set(thread.threadId, view);
    }
    if (thread.advances !== undefined) {
      view.advances = merge(view.advances, thread.advances.basis, thread.advances.items);
    }
    for (const pullRequest of thread.pullRequests ?? []) {
      view.pullRequests.set(
        pullRequest.pullRequestId,
        merge(
          view.pullRequests.get(pullRequest.pullRequestId) ?? null,
          pullRequest.basis,
          pullRequest.runs,
        ),
      );
    }
    if (thread.delegations !== undefined) {
      view.delegations = merge(
        view.delegations,
        thread.delegations.basis,
        thread.delegations.admissions,
      );
    }
    if (thread.runtime !== undefined) {
      const runtime = thread.runtime;
      view.runtime =
        view.runtime === null
          ? runtime
          : {
              basis: both(view.runtime.basis, runtime.basis),
              runs: [...view.runtime.runs, ...runtime.runs],
              waits: [...view.runtime.waits, ...runtime.waits],
              pauses: [...view.runtime.pauses, ...runtime.pauses],
            };
    }
    if (thread.agentMessages !== undefined) {
      view.agentMessages = merge(
        view.agentMessages,
        thread.agentMessages.basis,
        thread.agentMessages.sent,
      );
    }
  }
  return views;
};

interface AdvanceInfo {
  /** Whether every advance this thread made is known, so none can be missing from `latestMs`. */
  readonly known: boolean;
  readonly latestMs: number | null;
}

const isAdvance = (advance: TripwireAdvance) =>
  advance.kind !== "checkpoint_diff" ||
  advance.filesChanged + advance.linesAdded + advance.linesRemoved > 0;

const advanceInfo = (section: Section<TripwireAdvance> | null): AdvanceInfo => {
  if (section === null) return { known: false, latestMs: null };
  let known = section.basis === "observed";
  let latestMs: number | null = null;
  for (const advance of section.items) {
    if (!isAdvance(advance)) continue;
    const atMs = parseInstant(advance.at);
    if (atMs === null) {
      known = false;
    } else if (latestMs === null || atMs > latestMs) {
      latestMs = atMs;
    }
  }
  return { known, latestMs };
};

interface Measured {
  readonly kind: TripwireKind;
  readonly threadId: ThreadId;
  readonly subjectKey: string;
  readonly count: number;
  readonly threshold: number;
  readonly sinceMs: number | null;
  readonly lastAdvanceMs: number | null;
  readonly basis: TripwireBasis;
}

const toTripwire = (measured: Measured, now: string): ProgressTripwire => ({
  kind: measured.kind,
  level:
    measured.basis === "observed" ? tripwireLevelFor(measured.count, measured.threshold) : "clear",
  threadId: measured.threadId,
  subjectKey: measured.subjectKey,
  count: measured.count,
  threshold: measured.threshold,
  // An unreadable evaluation time cannot be normalized, so it is reported as given.
  since: measured.sinceMs === null ? now : formatInstant(measured.sinceMs),
  lastAdvanceAt: measured.lastAdvanceMs === null ? null : formatInstant(measured.lastAdvanceMs),
  basis: measured.basis,
});

interface ResolvedAttempt {
  readonly headSha: string;
  readonly attempt: number;
  readonly state: TripwireCheckRun["requiredState"];
  readonly atMs: number;
}

const compareAttempts = (left: ResolvedAttempt, right: ResolvedAttempt) =>
  left.atMs - right.atMs ||
  STATE_RANK[left.state] - STATE_RANK[right.state] ||
  compareText(left.headSha, right.headSha) ||
  left.attempt - right.attempt;

/** TW-1: red heads or reruns of one head since the last green required gate. */
const measureCiReviewStreak = (
  threadId: ThreadId,
  pullRequestId: string,
  section: Section<TripwireCheckRun>,
  nowMs: number | null,
  threshold: number,
): Measured => {
  let basis = section.basis;
  // The latest report of each run stands; at one instant the more decided state does.
  const attempts = new Map<string, ResolvedAttempt>();
  for (const run of section.items) {
    const atMs = parseInstant(run.observedAt);
    if (atMs === null) {
      basis = "unknown";
      continue;
    }
    const key = `${run.headSha}\u0000${run.attempt}`;
    const previous = attempts.get(key);
    const resolved = { headSha: run.headSha, attempt: run.attempt, state: run.requiredState, atMs };
    if (
      previous === undefined ||
      atMs > previous.atMs ||
      (atMs === previous.atMs && STATE_RANK[run.requiredState] > STATE_RANK[previous.state])
    ) {
      attempts.set(key, resolved);
    }
  }
  const ordered = [...attempts.values()].toSorted(compareAttempts);
  // An unknown current gate may already be green, so nothing it follows can be trusted to trip.
  if (ordered.at(-1)?.state === "unknown") basis = "unknown";
  const lastGreen = ordered.findLastIndex(({ state }) => state === "success");
  const streak = ordered.slice(lastGreen + 1);
  const redHeads = new Set(
    streak.filter(({ state }) => state === "failure").map(({ headSha }) => headSha),
  ).size;
  const runsPerHead = new Map<string, number>();
  for (const { headSha } of streak) runsPerHead.set(headSha, (runsPerHead.get(headSha) ?? 0) + 1);
  let reruns = 0;
  for (const runs of runsPerHead.values()) reruns = Math.max(reruns, runs - 1);
  const count = Math.max(redHeads, reruns);
  const lastGreenMs = lastGreen < 0 ? null : ordered[lastGreen]!.atMs;
  return {
    kind: "ci_review_streak",
    threadId,
    subjectKey: pullRequestSubjectKey(pullRequestId),
    count,
    threshold,
    sinceMs: count > 0 ? streak[0]!.atMs : (lastGreenMs ?? nowMs),
    lastAdvanceMs: lastGreenMs,
    basis,
  };
};

/** TW-2: distinct admissions of each scope within the window ending now. */
const measureRedelegation = (
  threadId: ThreadId,
  section: Section<TripwireDelegationAdmission>,
  advance: AdvanceInfo,
  nowMs: number | null,
  config: TripwireConfig["redelegation"],
): ReadonlyArray<Measured> => {
  const scopes = new Map<string, { unreadable: boolean; tasks: Map<string, number> }>();
  for (const admission of section.items) {
    let scope = scopes.get(admission.scopeKey);
    if (scope === undefined) {
      scope = { unreadable: false, tasks: new Map() };
      scopes.set(admission.scopeKey, scope);
    }
    const atMs = parseInstant(admission.admittedAt);
    if (atMs === null) {
      scope.unreadable = true;
      continue;
    }
    const previous = scope.tasks.get(admission.taskId);
    if (previous === undefined || atMs < previous) scope.tasks.set(admission.taskId, atMs);
  }
  const windowMs = config.windowMinutes * MINUTE_MS;
  return [...scopes.entries()].map(([scopeKey, scope]): Measured => {
    const inWindow =
      nowMs === null
        ? []
        : [...scope.tasks.values()]
            .filter((atMs) => atMs > nowMs - windowMs)
            .toSorted((left, right) => left - right);
    return {
      kind: "redelegation",
      threadId,
      subjectKey: scopeSubjectKey(scopeKey),
      count: inWindow.length,
      threshold: config.threshold,
      sinceMs: inWindow[0] ?? nowMs,
      lastAdvanceMs: advance.latestMs,
      basis:
        section.basis === "observed" && !scope.unreadable && nowMs !== null
          ? "observed"
          : "unknown",
    };
  });
};

type Interval = readonly [number, number];

/** Sorted, disjoint and merged. */
const unionOf = (intervals: ReadonlyArray<Interval>): Array<Interval> => {
  const merged: Array<Interval> = [];
  for (const [start, end] of intervals.toSorted(
    (left, right) => left[0] - right[0] || left[1] - right[1],
  )) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) {
      merged[merged.length - 1] = [last[0], Math.max(last[1], end)];
    } else if (end > start) {
      merged.push([start, end]);
    }
  }
  return merged;
};

const measureOf = (intervals: ReadonlyArray<Interval>) =>
  intervals.reduce((total, [start, end]) => total + (end - start), 0);

/** The overlap of two sorted, disjoint interval lists. */
const overlapOf = (left: ReadonlyArray<Interval>, right: ReadonlyArray<Interval>) => {
  let total = 0;
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const [leftStart, leftEnd] = left[leftIndex]!;
    const [rightStart, rightEnd] = right[rightIndex]!;
    total += Math.max(0, Math.min(leftEnd, rightEnd) - Math.max(leftStart, rightStart));
    if (leftEnd < rightEnd) leftIndex++;
    else rightIndex++;
  }
  return total;
};

/** TW-3: active runtime since the last advance, without calm waits or rate-limit pauses. */
const measureStalledAdvance = (
  threadId: ThreadId,
  runtime: RuntimeSection,
  advance: AdvanceInfo,
  nowMs: number | null,
  config: TripwireConfig["stalledAdvance"],
): Measured => {
  let readable = nowMs !== null;
  const spansOf = (
    spans: ReadonlyArray<{ readonly start: string; readonly end: string | null }>,
  ) => {
    const intervals: Array<Interval> = [];
    for (const span of spans) {
      const startMs = parseInstant(span.start);
      const endMs = span.end === null ? nowMs : parseInstant(span.end);
      if (startMs === null || endMs === null || endMs < startMs) {
        readable = false;
        continue;
      }
      intervals.push([startMs, endMs]);
    }
    return intervals;
  };
  const runs = spansOf(
    runtime.runs.map(({ startedAt, endedAt }) => ({ start: startedAt, end: endedAt })),
  );
  const excluded = unionOf([
    ...spansOf(
      runtime.waits
        .filter(({ primary }) => CALM_WAITS.has(primary))
        .map(({ since, until }) => ({ start: since, end: until })),
    ),
    ...spansOf(runtime.pauses.map(({ since, until }) => ({ start: since, end: until }))),
  ]);
  const clockStart = advance.latestMs ?? -Infinity;
  const active =
    nowMs === null
      ? []
      : unionOf(
          runs.map(([start, end]): Interval => [Math.max(start, clockStart), Math.min(end, nowMs)]),
        );
  const activeMs = measureOf(active) - overlapOf(active, excluded);
  const firstRunMs = runs.reduce<number | null>(
    (first, [start]) => (first === null || start < first ? start : first),
    null,
  );
  return {
    kind: "stalled_advance",
    threadId,
    subjectKey: ACTIVE_CLOCK_SUBJECT_KEY,
    count: Math.floor(Math.max(0, activeMs) / (config.intervalMinutes * MINUTE_MS)),
    threshold: config.threshold,
    sinceMs: advance.latestMs ?? firstRunMs ?? nowMs,
    lastAdvanceMs: advance.latestMs,
    basis: runtime.basis === "observed" && advance.known && readable ? "observed" : "unknown",
  };
};

interface DirectedMessage {
  readonly from: string;
  readonly messageId: string;
  readonly sentMs: number;
}

/** TW-4: round trips of non-awaited messages between two threads since either last advanced. */
const measureMessageCycles = (
  views: ReadonlyMap<string, ThreadView>,
  advances: ReadonlyMap<string, AdvanceInfo>,
  nowMs: number | null,
  threshold: number,
): ReadonlyArray<Measured> => {
  const pairs = new Map<
    string,
    {
      readonly low: ThreadId;
      readonly high: ThreadId;
      unreadable: boolean;
      messages: Map<string, DirectedMessage>;
    }
  >();
  for (const view of views.values()) {
    for (const message of view.agentMessages?.items ?? []) {
      if (message.awaited || message.toThreadId === view.threadId) continue;
      const [low, high] =
        view.threadId < message.toThreadId
          ? [view.threadId, message.toThreadId]
          : [message.toThreadId, view.threadId];
      const pairKey = `${low}\u0000${high}`;
      let pair = pairs.get(pairKey);
      if (pair === undefined) {
        pair = { low, high, unreadable: false, messages: new Map() };
        pairs.set(pairKey, pair);
      }
      const sentMs = parseInstant(message.sentAt);
      if (sentMs === null) {
        pair.unreadable = true;
        continue;
      }
      const messageKey = `${view.threadId}\u0000${message.messageId}`;
      const previous = pair.messages.get(messageKey);
      if (previous === undefined || sentMs < previous.sentMs) {
        pair.messages.set(messageKey, {
          from: view.threadId,
          messageId: message.messageId,
          sentMs,
        });
      }
    }
  }
  return [...pairs.values()].map((pair): Measured => {
    const sides = [pair.low, pair.high].map((threadId) => ({
      messages: views.get(threadId)?.agentMessages ?? null,
      advance: advances.get(threadId) ?? { known: false, latestMs: null },
    }));
    const anchorMs = sides.reduce<number | null>(
      (latest, { advance }) =>
        advance.latestMs === null || (latest !== null && latest >= advance.latestMs)
          ? latest
          : advance.latestMs,
      null,
    );
    const afterAnchor = [...pair.messages.values()]
      .filter(({ sentMs }) => anchorMs === null || sentMs > anchorMs)
      .toSorted(
        (left, right) =>
          left.sentMs - right.sentMs ||
          compareText(left.from, right.from) ||
          compareText(left.messageId, right.messageId),
      );
    let turns = 0;
    for (let index = 1; index < afterAnchor.length; index++) {
      if (afterAnchor[index]!.from !== afterAnchor[index - 1]!.from) turns++;
    }
    const count = Math.ceil(turns / 2);
    const observed =
      !pair.unreadable &&
      sides.every(({ messages, advance }) => messages?.basis === "observed" && advance.known);
    return {
      kind: "message_cycle",
      threadId: pair.low,
      subjectKey: peerSubjectKey(pair.high),
      count,
      threshold,
      sinceMs: count > 0 ? afterAnchor[0]!.sentMs : (anchorMs ?? nowMs),
      lastAdvanceMs: anchorMs,
      basis: observed ? "observed" : "unknown",
    };
  });
};

const compareTripwires = (left: ProgressTripwire, right: ProgressTripwire) =>
  compareText(left.threadId, right.threadId) ||
  KIND_ORDER.get(left.kind)! - KIND_ORDER.get(right.kind)! ||
  compareText(left.subjectKey, right.subjectKey);

/**
 * Evaluates every tripwire the inputs can speak to, one per thread, kind and subject, ordered by
 * thread, kind and subject. Pure: it reads IDs, counts, hashes, timestamps and states, and it
 * does not depend on the order of its input. An unreadable time or an unobserved section makes
 * the affected tripwire's basis unknown, and an unknown basis is always clear.
 */
export const evaluateTripwires = (
  input: EvaluateTripwiresInput,
  config: TripwireConfig = DEFAULT_TRIPWIRE_CONFIG,
): ReadonlyArray<ProgressTripwire> => {
  const resolved = resolveConfig(config);
  const nowMs = parseInstant(input.now);
  const views = viewThreads(input.threads);
  const advances = new Map(
    [...views.values()].map((view) => [view.threadId as string, advanceInfo(view.advances)]),
  );
  const measured: Array<Measured> = [];
  for (const view of views.values()) {
    const advance = advances.get(view.threadId)!;
    for (const [pullRequestId, section] of view.pullRequests) {
      measured.push(
        measureCiReviewStreak(
          view.threadId,
          pullRequestId,
          section,
          nowMs,
          resolved.ciReviewStreak.threshold,
        ),
      );
    }
    if (view.delegations !== null) {
      measured.push(
        ...measureRedelegation(
          view.threadId,
          view.delegations,
          advance,
          nowMs,
          resolved.redelegation,
        ),
      );
    }
    if (view.runtime !== null) {
      measured.push(
        measureStalledAdvance(view.threadId, view.runtime, advance, nowMs, resolved.stalledAdvance),
      );
    }
  }
  measured.push(...measureMessageCycles(views, advances, nowMs, resolved.messageCycle.threshold));
  return measured.map((entry) => toTripwire(entry, input.now)).toSorted(compareTripwires);
};
