import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ObligationKind,
  THREAD_WAIT_CAPABILITY,
  THREAD_WAIT_LABEL_MAX_LENGTH,
  THREAD_WAIT_MAX_OBLIGATIONS,
  THREAD_WAIT_SUMMARY_MAX_LENGTH,
  WaitPrimary,
  obligationKey,
  type Obligation,
  type ObligationId,
  type RecoveryCode,
  type ThreadWaitCounts,
  type ThreadWaitState,
  type WaitAction,
} from "@t3tools/contracts/jones/threadWait";
import * as DateTime from "effect/DateTime";

import {
  OBLIGATION_CLASS_WAITS,
  OBLIGATION_KIND_DESCRIPTORS,
  RECOVERY_CODE_DESCRIPTORS,
  WAIT_PRIMARY_DESCRIPTORS,
} from "./obligationTaxonomy.ts";

/** An obligation as its source reports it. A source lists only what is still open. */
export interface OpenObligation {
  readonly id: ObligationId;
  readonly kind: ObligationKind;
  /** Blank falls back to the kind's label. */
  readonly label?: string;
  /** An ISO instant with a zone. Anything else reads as unknown. */
  readonly since?: string | null;
  /** The armed wake, as an ISO instant with a zone. Anything else reads as not armed. */
  readonly wakeAt?: string | null;
  /** A recovery need the source itself established. */
  readonly recoveryCode?: RecoveryCode | null;
  readonly threadId?: ThreadId;
  readonly environmentId?: EnvironmentId;
}

export interface ProjectThreadWaitInput {
  /** Order does not matter. Reports of one kind and id count once; a recovery need stands. */
  readonly obligations: ReadonlyArray<OpenObligation>;
  /** Kinds nothing could answer for. Their absence above is unobserved, not proven. */
  readonly unobservedKinds?: ReadonlyArray<ObligationKind>;
}

interface Projected {
  readonly obligation: Obligation;
  readonly waitPrecedence: number;
  readonly recoveryPrecedence: number;
  readonly kindPrecedence: number;
  readonly sinceMs: number | null;
  readonly wakeMs: number | null;
  readonly actionLabel: string | null;
}

const ELLIPSIS = "…";
// A zone is required: a bare local time would mean a different instant on each host.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const UNPRINTABLE_RUN = /[\s\p{Cc}]+/gu;

const formatInstant = (epochMs: number | null) =>
  epochMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(epochMs));

const parseInstant = (value: string | null | undefined): number | null => {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return null;
  const date = value.slice(0, 10);
  const dayMs = Date.parse(date);
  // The runtime rolls an impossible day, such as 30 February, into the next month.
  if (!Number.isFinite(dayMs) || formatInstant(dayMs)?.slice(0, 10) !== date) return null;
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? epochMs : null;
};

const clampText = (text: string, maxLength: number): string => {
  if (text.length <= maxLength) return text;
  let end = Math.max(maxLength - ELLIPSIS.length, 0);
  const last = text.charCodeAt(end - 1);
  // Cutting after a high surrogate would leave half a character.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}${ELLIPSIS}`;
};

const oneLine = (text: string) => text.replace(UNPRINTABLE_RUN, " ").trim();

const UNRANKED = Number.MAX_SAFE_INTEGER;

// A usage-limit pause with no armed resume never clears by itself, so it is never the calm
// `paused_rate_limit`. Whatever else its source found, the missing resume is what recovery fixes.
const recoveryCodeOf = (source: OpenObligation, wakeMs: number | null): RecoveryCode | null =>
  source.kind === "usage_limit_resume" && wakeMs === null ? "RC-07" : (source.recoveryCode ?? null);

const project = (source: OpenObligation): Projected => {
  const descriptor = OBLIGATION_KIND_DESCRIPTORS[source.kind];
  const sinceMs = parseInstant(source.since);
  const wakeMs = parseInstant(source.wakeAt);
  const recoveryCode = recoveryCodeOf(source, wakeMs);
  const fields = {
    id: source.id,
    kind: source.kind,
    label: clampText(oneLine(source.label ?? "") || descriptor.label, THREAD_WAIT_LABEL_MAX_LENGTH),
    since: formatInstant(sinceMs),
    wakeAt: formatInstant(wakeMs),
    ...(source.threadId === undefined ? {} : { threadId: source.threadId }),
    ...(source.environmentId === undefined ? {} : { environmentId: source.environmentId }),
  };
  const ranks = { kindPrecedence: descriptor.precedence, sinceMs, wakeMs };
  if (recoveryCode !== null) {
    const recovery = RECOVERY_CODE_DESCRIPTORS[recoveryCode];
    return {
      ...ranks,
      obligation: {
        ...fields,
        actionability: "recovery",
        wait: "blocked_recovery_needed",
        recoveryCode,
      },
      waitPrecedence: WAIT_PRIMARY_DESCRIPTORS.blocked_recovery_needed.precedence,
      recoveryPrecedence: recovery.precedence,
      actionLabel: recovery.remedy,
    };
  }
  if (descriptor.class === "owner_input") {
    return {
      ...ranks,
      obligation: {
        ...fields,
        actionability: "owner",
        wait: OBLIGATION_CLASS_WAITS[descriptor.class],
        recoveryCode: null,
      },
      waitPrecedence: WAIT_PRIMARY_DESCRIPTORS.needs_owner_input.precedence,
      recoveryPrecedence: UNRANKED,
      actionLabel: descriptor.ownerAction,
    };
  }
  const wait = OBLIGATION_CLASS_WAITS[descriptor.class];
  return {
    ...ranks,
    obligation: { ...fields, actionability: "none", wait, recoveryCode: null },
    waitPrecedence: wait === null ? UNRANKED : WAIT_PRIMARY_DESCRIPTORS[wait].precedence,
    recoveryPrecedence: UNRANKED,
    actionLabel: null,
  };
};

const compareKnownFirst = (left: number | null, right: number | null) =>
  left === right ? 0 : left === null ? 1 : right === null ? -1 : left - right;

const compareText = (left: string | undefined, right: string | undefined) =>
  left === right ? 0 : left === undefined ? 1 : right === undefined ? -1 : left < right ? -1 : 1;

// Most actionable first, then the oldest. Two obligations never tie: they differ in kind or id.
const compareProjected = (left: Projected, right: Projected): number =>
  left.waitPrecedence - right.waitPrecedence ||
  left.recoveryPrecedence - right.recoveryPrecedence ||
  left.kindPrecedence - right.kindPrecedence ||
  compareKnownFirst(left.sinceMs, right.sinceMs) ||
  compareText(left.obligation.id, right.obligation.id);

// Orders reports of one obligation. A recovery need is the more specific finding, so it stands
// over a plain report whatever the kind. The rest keeps the choice independent of input order.
const compareReports = (left: Projected, right: Projected): number =>
  left.recoveryPrecedence - right.recoveryPrecedence ||
  compareKnownFirst(left.sinceMs, right.sinceMs) ||
  compareKnownFirst(left.wakeMs, right.wakeMs) ||
  compareText(left.obligation.label, right.obligation.label) ||
  compareText(left.obligation.threadId, right.obligation.threadId) ||
  compareText(left.obligation.environmentId, right.obligation.environmentId);

const COUNT_KEYS = {
  needs_owner_input: "needsOwnerInput",
  blocked_recovery_needed: "blockedRecoveryNeeded",
  paused_rate_limit: "pausedRateLimit",
  waiting_on_ci: "waitingOnCi",
  waiting_on_children: "waitingOnChildren",
} as const satisfies Record<WaitPrimary, Exclude<keyof ThreadWaitCounts, "total" | "plumbing">>;

const WAITS_BY_PRECEDENCE = WaitPrimary.literals.toSorted(
  (left, right) =>
    WAIT_PRIMARY_DESCRIPTORS[left].precedence - WAIT_PRIMARY_DESCRIPTORS[right].precedence,
);

const earliestSince = (projected: ReadonlyArray<Projected>): number | null => {
  let earliest: number | null = null;
  for (const { sinceMs } of projected) {
    if (sinceMs !== null && (earliest === null || sinceMs < earliest)) earliest = sinceMs;
  }
  return earliest;
};

const withMore = (lead: string, detail: string, count: number) => {
  const more = count > 1 ? ` (+${count - 1} more)` : "";
  const room = THREAD_WAIT_SUMMARY_MAX_LENGTH - lead.length - more.length;
  return clampText(
    `${lead}${clampText(detail, Math.max(room, 1))}${more}`,
    THREAD_WAIT_SUMMARY_MAX_LENGTH,
  );
};

const summarize = (
  primary: WaitPrimary | null,
  behind: ReadonlyArray<Projected>,
  running: boolean,
  complete: boolean,
): string => {
  const first = behind[0];
  if (primary === null || first === undefined) {
    if (running) return "Running";
    return complete ? "Not waiting" : "No wait observed, but coverage is incomplete";
  }
  const { label } = WAIT_PRIMARY_DESCRIPTORS[primary];
  const { obligation } = first;
  if (obligation.recoveryCode !== null) {
    return withMore(
      `${label} (${obligation.recoveryCode}): `,
      RECOVERY_CODE_DESCRIPTORS[obligation.recoveryCode].label,
      behind.length,
    );
  }
  if (primary === "paused_rate_limit" && obligation.wakeAt !== null) {
    return withMore(`${label} until `, obligation.wakeAt, behind.length);
  }
  return withMore(`${label}: `, obligation.label, behind.length);
};

/**
 * Derives a thread's wait state from its open obligations. It is pure and total: the result
 * depends only on the set of obligations, never on their order, a clock or stored state.
 */
export const projectThreadWait = (input: ProjectThreadWaitInput): ThreadWaitState => {
  const standing = new Map<string, Projected>();
  for (const source of input.obligations) {
    const report = project(source);
    const key = obligationKey(report.obligation);
    const other = standing.get(key);
    if (other === undefined || compareReports(report, other) < 0) standing.set(key, report);
  }
  const open = [...standing.values()].toSorted(compareProjected);

  const counts = {
    total: open.length,
    needsOwnerInput: 0,
    blockedRecoveryNeeded: 0,
    pausedRateLimit: 0,
    waitingOnCi: 0,
    waitingOnChildren: 0,
    plumbing: 0,
  };
  let nextWake: Projected | undefined;
  let nextWakeMs = Number.POSITIVE_INFINITY;
  for (const projected of open) {
    const { wait } = projected.obligation;
    counts[wait === null ? "plumbing" : COUNT_KEYS[wait]] += 1;
    if (projected.wakeMs !== null && projected.wakeMs < nextWakeMs) {
      nextWake = projected;
      nextWakeMs = projected.wakeMs;
    }
  }

  // A running thread is not waiting on calm work it started, but it still stops for an owner
  // or a recovery. A run that itself needs recovery already leads every calm wait.
  const running = open.some(({ obligation }) => obligation.kind === "active_run");
  const primary =
    WAITS_BY_PRECEDENCE.find(
      (wait) =>
        counts[COUNT_KEYS[wait]] > 0 &&
        (WAIT_PRIMARY_DESCRIPTORS[wait].actionability !== "none" || !running),
    ) ?? null;
  const behind =
    primary === null ? [] : open.filter(({ obligation }) => obligation.wait === primary);
  const first = behind[0];

  let action: WaitAction | null = null;
  if (first !== undefined && first.actionLabel !== null) {
    const { obligation } = first;
    const target = {
      obligationId: obligation.id,
      obligationKind: obligation.kind,
      label: first.actionLabel,
    };
    if (obligation.actionability === "recovery") {
      action = { ...target, actionability: "recovery", recoveryCode: obligation.recoveryCode };
    } else if (obligation.actionability === "owner") {
      action = { ...target, actionability: "owner" };
    }
  }

  const unobserved = new Set(input.unobservedKinds);
  const unobservedKinds = ObligationKind.literals.filter((kind) => unobserved.has(kind));
  const complete = unobservedKinds.length === 0;

  return {
    schemaVersion: THREAD_WAIT_CAPABILITY.schemaVersion,
    primary,
    actionability: primary === null ? "none" : WAIT_PRIMARY_DESCRIPTORS[primary].actionability,
    since: formatInstant(earliestSince(behind)),
    summary: summarize(primary, behind, running, complete),
    counts,
    obligations: open.slice(0, THREAD_WAIT_MAX_OBLIGATIONS).map(({ obligation }) => obligation),
    truncated: open.length > THREAD_WAIT_MAX_OBLIGATIONS,
    nextWake:
      nextWake === undefined || nextWake.obligation.wakeAt === null
        ? null
        : {
            at: nextWake.obligation.wakeAt,
            obligationId: nextWake.obligation.id,
            obligationKind: nextWake.obligation.kind,
          },
    action,
    coverage: { complete, unobservedKinds },
  };
};
