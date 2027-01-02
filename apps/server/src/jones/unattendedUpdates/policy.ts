import type { FleetFollowerBlocker } from "@t3tools/contracts/jones/fleet-updates";
import {
  describeBlockers,
  QUIET_INPUT_IDLE_MS,
  workBlockers,
  type AutomaticActivationDecision,
  type HostWorkSnapshot,
} from "../updates/followerPolicy.ts";

const MINUTE = 60_000;

/**
 * The owner's overnight rules; change them here. `messageIdleMs` and `installSpacingMs` apply only
 * while agents run. `windowReserveMs` is the time a laptop install needs before the window ends.
 */
export const OVERNIGHT_RULES = {
  maxAgents: 3,
  inputIdleMs: QUIET_INPUT_IDLE_MS,
  messageIdleMs: 30 * MINUTE,
  installSpacingMs: 6 * 60 * MINUTE,
  calmMs: 10 * MINUTE,
  windowReserveMs: 30 * MINUTE,
} as const;

/** Work on this host as the overnight rules see it: what counts, and what a restart would lose. */
export interface OvernightWork extends HostWorkSnapshot {
  /** Agents a provider runs inside its own turn. They count, and a restart loses them. */
  readonly nativeSubagents: number;
  /** Runs still preparing or starting, which have no native turn to resume yet. */
  readonly startingRuns: number;
  /** Running runs that restart continuation would not resume, such as one without a native thread. */
  readonly unresumableRuns: number;
  /** Epoch milliseconds of the latest recent message a person sent; null when there is none. */
  readonly lastPersonMessageAt: number | null;
}

export type OvernightSkipCode =
  | "work-unreadable"
  | "too-many-agents"
  | "count-not-settled"
  | "work-running"
  | "recent-input"
  | "continuation-off"
  | "agent-cannot-resume"
  | "recent-message"
  | "recent-install";

export type OvernightDecision =
  | { readonly ready: true; readonly agents: number }
  | {
      readonly ready: false;
      readonly agents: number | null;
      readonly code: OvernightSkipCode;
      readonly reason: string;
    };

export const overnightAgentCount = (
  work: Pick<OvernightWork, "activeRuns" | "unheldQueuedRuns" | "nativeSubagents">,
): number => work.activeRuns + work.unheldQueuedRuns + work.nativeSubagents;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const minutesLeft = (ms: number) => plural(Math.max(1, Math.ceil(ms / MINUTE)), "minute");

/**
 * What still blocks while agents run. The runs themselves do not, and neither does a provider's
 * dynamic tool call: it belongs to a turn that resumes, and restart continuation ignores it too.
 * A queued run survives only where the update carries queues over, which a laptop restart does not.
 */
function losses(
  work: OvernightWork,
  runningTerminals: number,
  queuesCarryOver: boolean,
): string | undefined {
  const blockers = workBlockers(
    {
      ...work,
      activeRuns: 0,
      unheldQueuedRuns: queuesCarryOver ? 0 : work.unheldQueuedRuns,
      pendingRequests: work.pendingRequests.filter(({ kind }) => kind !== "dynamic_tool_call"),
    },
    runningTerminals,
  );
  return blockers.length === 0 ? undefined : describeBlockers(blockers);
}

/** Whether an unattended install may start now, from one reading of this host. */
export function overnightDecision(input: {
  readonly now: number;
  readonly lastInputAt: number;
  readonly runningTerminals: number;
  readonly work: OvernightWork | "unavailable";
  /** Since when the count has stayed at or below the limit without a gap; null when unknown. */
  readonly calmSince: number | null;
  readonly lastInstallAt: number | null;
  readonly continueThreads: boolean;
  readonly queuesCarryOver: boolean;
  readonly rules?: typeof OVERNIGHT_RULES;
}): OvernightDecision {
  const rules = input.rules ?? OVERNIGHT_RULES;
  const { now, work } = input;
  if (work === "unavailable")
    return {
      ready: false,
      agents: null,
      code: "work-unreadable",
      reason: "Running work on this computer could not be read.",
    };
  const agents = overnightAgentCount(work);
  const skip = (code: OvernightSkipCode, reason: string): OvernightDecision => ({
    ready: false,
    agents,
    code,
    reason,
  });
  if (agents > rules.maxAgents)
    return skip(
      "too-many-agents",
      `${plural(agents, "agent")} were running or queued. The limit is ${rules.maxAgents}.`,
    );
  const calmUntil = input.calmSince === null ? now + rules.calmMs : input.calmSince + rules.calmMs;
  if (now < calmUntil)
    return skip(
      "count-not-settled",
      `The number of agents has to stay at ${rules.maxAgents} or fewer for ${minutesLeft(rules.calmMs)} (${minutesLeft(calmUntil - now)} left).`,
    );

  if (agents === 0) {
    const blockers = workBlockers(work, input.runningTerminals);
    if (blockers.length > 0)
      return skip("work-running", `A restart would cut ${describeBlockers(blockers)}.`);
    const idleUntil = input.lastInputAt + rules.inputIdleMs;
    if (now < idleUntil)
      return skip(
        "recent-input",
        `There was input in the last ${minutesLeft(rules.inputIdleMs)} (${minutesLeft(idleUntil - now)} left).`,
      );
    return { ready: true, agents };
  }

  if (!input.continueThreads)
    return skip(
      "continuation-off",
      `${plural(agents, "agent")} would not resume because “Continue threads after restarts” is off.`,
    );
  const lost = losses(work, input.runningTerminals, input.queuesCarryOver);
  if (lost !== undefined) return skip("work-running", `A restart would cut ${lost}.`);
  const stuck = work.startingRuns + work.unresumableRuns + work.nativeSubagents;
  if (stuck > 0)
    return skip(
      "agent-cannot-resume",
      `${plural(stuck, "agent")} could not resume after a restart.`,
    );
  if (work.lastPersonMessageAt !== null && now < work.lastPersonMessageAt + rules.messageIdleMs)
    return skip(
      "recent-message",
      `Someone sent a message in the last ${minutesLeft(rules.messageIdleMs)} while ${plural(agents, "agent")} worked (${minutesLeft(work.lastPersonMessageAt + rules.messageIdleMs - now)} left).`,
    );
  // "More than" six hours: exactly six hours is still too recent.
  if (input.lastInstallAt === null || now <= input.lastInstallAt + rules.installSpacingMs)
    return skip(
      "recent-install",
      `${plural(agents, "agent")} were running and the last install was not more than ${rules.installSpacingMs / (60 * MINUTE)} hours ago.`,
    );
  return { ready: true, agents };
}

/** A gap this long between samples, such as sleep, proves nothing about the time in between. */
export const CALM_SAMPLE_GAP_MS = 2.5 * MINUTE;

/**
 * Remembers since when the count has stayed at or below the limit. An unreadable sample or a long
 * gap starts it again, and so does a restart of this server.
 */
export function createCalmTracker(rules: typeof OVERNIGHT_RULES = OVERNIGHT_RULES) {
  let since: number | null = null;
  let sampledAt: number | null = null;
  return {
    note: (now: number, agents: number | "unavailable"): number | null => {
      if (sampledAt !== null && now - sampledAt > CALM_SAMPLE_GAP_MS) since = null;
      sampledAt = now;
      since = agents === "unavailable" || agents > rules.maxAgents ? null : (since ?? now);
      return since;
    },
    reset: () => {
      since = null;
      sampledAt = null;
    },
  };
}

/**
 * The overnight decision in a following host's own terms. Installed clients decode a closed list
 * of blocker kinds, so the reason carries the detail.
 */
export function overnightActivation(
  inputIdleMs: number,
  decision: OvernightDecision,
): AutomaticActivationDecision {
  if (decision.ready) return { ready: true, inputIdleMs, blockers: [] };
  const blockers: ReadonlyArray<FleetFollowerBlocker> =
    decision.agents === null
      ? [{ kind: "unknown", count: 1 }]
      : decision.agents === 0
        ? []
        : [{ kind: "run", count: decision.agents }];
  return { ready: false, inputIdleMs, blockers, reason: decision.reason };
}
