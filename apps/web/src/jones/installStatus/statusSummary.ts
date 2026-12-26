import type {
  InstallPlanDeviceState,
  JoinBlockerCategory,
  JoinBlockerCode,
} from "@t3tools/client-runtime/jones/install-plan";
import { msg, part, plural } from "gt-react";
import { type MessageResolver } from "../../i18n/messages";
import { m } from "../i18n/messages";
import { resolveJonesSourceCurrency } from "../fleetUpdates/sourceCurrency";

/**
 * Semantic status colors: success is done or current, warning waits, works or needs a look,
 * destructive failed or cannot be reached. Neutral and info carry no judgement.
 */
export type StatusTone = "success" | "warning" | "destructive" | "neutral" | "info";

export interface StatusSummary {
  readonly tone: StatusTone;
  /** A short plain-English status such as "Up to date" or "Install failed". */
  readonly headline: string;
  /** One line of context. Raw codes and IDs stay in technical details. */
  readonly detail?: string;
  /** Counted in a canceled plan's summary: never ran, or still needs a look. */
  readonly kind?: "skipped" | "review";
}

const FULL_SOURCE = /^[a-f0-9]{40}$/;

/** Where a device's running build stands against this plan's target. */
export type BuildCurrency = "current" | "behind" | "unknown";

/**
 * Exact source equality only. A different build is "behind" the plan target because the target
 * is the build being rolled out; versions and dates never order builds.
 */
export function buildCurrency(
  installedSource: string | undefined,
  targetSource: string | undefined,
): BuildCurrency {
  switch (resolveJonesSourceCurrency({ installedSource, targetSource })) {
    case "current":
      return "current";
    case "behind":
      return "behind";
    case "unknown":
      // Without ancestry evidence, two distinct full commits resolve as unknown.
      return FULL_SOURCE.test(installedSource ?? "") && FULL_SOURCE.test(targetSource ?? "")
        ? "behind"
        : "unknown";
    default:
      return "unknown";
  }
}

/** Removes a raw receipt code the runtime appends, such as " · install-failed". */
export function withoutStatusCode(text: string | undefined, code: string | undefined) {
  if (text === undefined || code === undefined) return text;
  const suffix = ` · ${code}`;
  return text.includes(suffix) ? text.split(suffix).join("") : text;
}

export interface DeviceStatusInput {
  /** The plan member's ledger-derived phase, absent for a device outside the plan. */
  readonly phase?: InstallPlanDeviceState;
  /** The line the panel shows for this device, before plain-English cleanup. */
  readonly text?: string;
  readonly membership?: "selected" | "removed";
  readonly operationCount?: number;
  /** Fresh status shows the device running this plan's exact target source. */
  readonly runningTarget?: boolean;
  /** The host refused the plan's older build because it already runs a newer one. */
  readonly runsNewerBuild?: boolean;
  readonly launcherOutcomeUnconfirmed?: boolean;
  readonly setupUnconfirmed?: boolean;
  /** A closed plan still has outstanding recovery work on this device. */
  readonly recoveryPending?: boolean;
  readonly progress?: {
    readonly active: boolean;
    readonly kind: "install" | "download";
    readonly phase: string;
    readonly restarting?: boolean;
  };
  readonly attention?: { readonly kind: string; readonly text?: string };
  /** An older plan still needs recovery on this device, so it cannot join. */
  readonly recoveryHeld?: boolean;
  /** Why this device cannot join the plan, when it cannot. */
  readonly joinReason?: string;
  readonly joinCode?: JoinBlockerCode;
  readonly joinCategory?: JoinBlockerCategory;
  readonly currency?: BuildCurrency;
  readonly code?: string;
  readonly laptopVerified?: boolean;
  readonly closed?: boolean;
}

const SILENT = new Set(["unreachable", "restart-silent"]);

/** A queued device's detail under "Waiting on Laptop"; overview rows omit it beside that badge. */
export const WAITING_ON_LAPTOP_DETAIL = msg("Starts after Laptop updates");

function capitalize(text: string) {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

function cleaned(input: DeviceStatusInput) {
  return withoutStatusCode(input.text, input.code);
}

/** One plain-English status per device, with no contradicting second status. */
export function deviceStatusSummary(
  input: DeviceStatusInput,
  resolve: MessageResolver = m,
): StatusSummary {
  return sentence(deviceSummary(input, resolve));
}

/** Runtime text for work that never began, such as "Not started · scheduling closed". */
function neverStarted(text: string | undefined, resolve: MessageResolver) {
  const reason = text?.match(/^Not started · (.+)$/)?.[1];
  if (reason !== undefined) return resolve(msg`Never started · ${{ reason }}`);
  return text ?? resolve(msg("Never started"));
}

/** Details read as their own sentence fragment after the status badge. */
function sentence(summary: StatusSummary): StatusSummary {
  return summary.detail === undefined
    ? summary
    : { ...summary, detail: capitalize(summary.detail) };
}

function deviceSummary(input: DeviceStatusInput, resolve: MessageResolver): StatusSummary {
  const { phase } = input;
  if (phase === undefined && input.recoveryHeld)
    return {
      tone: "warning",
      kind: "review",
      headline: resolve(msg("Needs review")),
      detail: resolve(msg("Review an older update in Recovery history before joining")),
    };
  // Silence outranks older evidence: a stale reading cannot say whether a device is current.
  if (!input.recoveryPending && input.attention !== undefined && SILENT.has(input.attention.kind))
    return {
      tone: "destructive",
      headline: resolve(msg("Can't reach")),
      detail: (input.attention.text ?? "").replace(/^Can't reach · /, ""),
    };
  if (phase === undefined) {
    const detail = input.joinReason;
    if (detail !== undefined) {
      switch (input.joinCode) {
        case "no_device_status":
        case "status_loading":
        case "enrollment_pending":
        case "following_enrollment_pending":
          return { tone: "neutral", headline: resolve(msg("Checking status")), detail };
        case "session_checking":
          return { tone: "neutral", headline: resolve(msg("Checking access")), detail };
        case "status_stale":
          return { tone: "warning", headline: resolve(msg("Status stale")), detail };
        case "enrollment_read_failed":
        case "session_check_failed":
          return { tone: "warning", headline: resolve(msg("Can't verify")), detail };
        default:
          return { tone: "neutral", headline: resolve(msg("Can't join")), detail };
      }
    }
    if (input.currency === "current")
      return {
        tone: "success",
        headline: resolve(msg("Up to date")),
        detail: resolve(msg("Not in this plan")),
      };
    if (input.currency === "behind")
      return {
        tone: "warning",
        headline: resolve(msg("Lagging behind")),
        detail: resolve(msg("Not in this plan")),
      };
    return { tone: "neutral", kind: "skipped", headline: resolve(msg("Not in plan")) };
  }
  if (phase === "removed") {
    if (input.runningTarget)
      return {
        tone: "success",
        headline: resolve(msg("Up to date")),
        detail: resolve(msg("Skipped in this plan · already on this build")),
      };
    if ((input.operationCount ?? 0) === 0)
      return {
        tone: "neutral",
        kind: "skipped",
        headline: resolve(msg("Not in plan")),
        detail: resolve(msg("Removed before it started")),
      };
    return {
      tone: "neutral",
      headline: resolve(msg("Removed")),
      detail: cleaned(input)?.replace(/^Removed · /, "") ?? resolve(msg("Removed from this plan")),
    };
  }
  const text = cleaned(input);
  if (input.recoveryPending)
    return {
      tone: "warning",
      kind: "review",
      headline: resolve(msg("Needs review")),
      detail:
        text === undefined
          ? resolve(msg("Recovery pending"))
          : resolve(msg`${{ text }} · Recovery pending`),
    };
  if (input.launcherOutcomeUnconfirmed)
    return {
      tone: "warning",
      headline: input.runningTarget
        ? resolve(msg("Running new build"))
        : resolve(msg("Status unknown")),
      ...(input.runningTarget ? {} : { kind: "review" as const }),
      ...(text === undefined ? {} : { detail: text }),
    };
  // Fresh proof of the target build outranks an earlier attempt's failed progress.
  if (phase === "done")
    return {
      tone: "success",
      headline: resolve(msg("Updated")),
      detail: resolve(msg("Verified on this build")),
    };
  if (phase === "updated-elsewhere")
    return {
      tone: "success",
      headline: resolve(msg("Up to date")),
      detail: resolve(msg("Already on this build")),
    };
  if (input.runsNewerBuild)
    return {
      tone: "neutral",
      headline: resolve(msg("Waiting")),
      detail: resolve(msg("Already on a newer build than this plan")),
    };
  if (input.progress?.phase === "failed")
    return {
      tone: "destructive",
      headline:
        input.progress.kind === "install"
          ? resolve(msg("Install failed"))
          : resolve(msg("Didn't update")),
      ...(text === undefined ? {} : { detail: text }),
    };
  if (input.progress?.active) {
    const headline =
      input.progress.kind === "download"
        ? resolve(msg("Downloading"))
        : input.progress.restarting
          ? resolve(msg("Restarting"))
          : resolve(msg("Installing"));
    return { tone: "warning", headline, ...(text === undefined ? {} : { detail: text }) };
  }
  if (text === "Install didn't finish" || text === "Install request did not start")
    return { tone: "destructive", headline: resolve(msg("Install failed")), detail: text };
  if (text === "Download request did not start")
    return { tone: "destructive", headline: resolve(msg("Didn't update")), detail: text };
  if (input.setupUnconfirmed)
    return input.closed
      ? {
          tone: "warning",
          kind: "review",
          headline: resolve(msg("Needs review")),
          detail: text ?? resolve(msg("Update setup unconfirmed")),
        }
      : {
          tone: "warning",
          headline: resolve(msg("Starting")),
          ...(text === undefined ? {} : { detail: text }),
        };
  switch (phase) {
    case "not-started":
      return {
        tone: "warning",
        headline: input.closed ? resolve(msg("Didn't run")) : resolve(msg("Didn't update")),
        ...(input.closed ? { kind: "skipped" as const } : {}),
        detail: neverStarted(text, resolve),
      };
    case "queued":
      if (input.closed)
        return {
          tone: "warning",
          kind: "skipped",
          headline: resolve(msg("Didn't run")),
          detail: neverStarted(text, resolve),
        };
      return input.laptopVerified
        ? {
            tone: "warning",
            headline: resolve(msg("Queued")),
            ...(text === undefined ? {} : { detail: text }),
          }
        : {
            tone: "warning",
            headline: resolve(msg("Waiting on Laptop")),
            detail: resolve(WAITING_ON_LAPTOP_DETAIL),
          };
    case "directive":
    case "reserved":
      return {
        tone: "warning",
        headline: resolve(msg("Starting")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "downloading":
    case "verifying":
      return {
        tone: "warning",
        headline: resolve(msg("Downloading")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "stop-requested":
      return {
        tone: "warning",
        headline: resolve(msg("Stopping")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "installing":
      return {
        tone: "warning",
        headline: resolve(msg("Installing")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "staged":
      return {
        tone: "warning",
        headline: resolve(msg("Downloaded")),
        detail: text?.replace(/^Downloaded · /, "") ?? resolve(msg("Ready to install")),
      };
    case "stopped":
    case "ended":
      return {
        tone: "warning",
        headline: resolve(msg("Stopped")),
        detail: text?.replace(/^Stopped · /, "") ?? resolve(msg("Nothing installed")),
      };
    case "not-updated":
    case "blocked":
      return {
        tone: "destructive",
        headline: resolve(msg("Didn't update")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "rolled-back":
      return {
        tone: "destructive",
        headline: resolve(msg("Rolled back")),
        detail: resolve(msg("Returned to the previous build")),
      };
    case "held":
      return {
        tone: "warning",
        kind: "review",
        headline: resolve(msg("Needs review")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "unknown":
      return {
        tone: "warning",
        kind: "review",
        headline: resolve(msg("Status unknown")),
        ...(text === undefined ? {} : { detail: text }),
      };
    case "fenced":
      return {
        tone: "warning",
        headline: resolve(msg("Waiting")),
        ...(text === undefined ? {} : { detail: text }),
      };
  }
}

export interface LaptopStatusInput {
  readonly phase: string;
  readonly text?: string;
  readonly archived: boolean;
  readonly recoveryPending: boolean;
  readonly reopenToCheckInstall: boolean;
  readonly gateIssue?: { readonly phase: "gatePaused" | "gateClosed"; readonly title: string };
  /** The latest Laptop attempt did not commit, although the gate verified the build. */
  readonly earlierAttemptFailed: boolean;
  readonly lastStep?: string;
  readonly progress?: { readonly active: boolean; readonly restarting?: boolean };
  readonly code?: string;
}

export function laptopStatusSummary(
  input: LaptopStatusInput,
  resolve: MessageResolver = m,
): StatusSummary {
  return sentence(laptopSummary(input, resolve));
}

function laptopSummary(input: LaptopStatusInput, resolve: MessageResolver): StatusSummary {
  const text = withoutStatusCode(input.text, input.code);
  const detail = text === undefined ? {} : { detail: text };
  if (input.archived && input.phase === "preview")
    return { tone: "neutral", headline: resolve(msg("No update recorded")) };
  if (input.archived && input.recoveryPending)
    return {
      tone: "warning",
      kind: "review",
      headline: resolve(msg("Needs review")),
      detail:
        text === undefined
          ? resolve(msg("Recovery pending"))
          : resolve(msg`${{ text }} · Recovery pending`),
    };
  if (input.gateIssue?.phase === "gatePaused")
    return { tone: "warning", headline: resolve(msg("Paused")), detail: input.gateIssue.title };
  if (input.gateIssue !== undefined)
    return {
      tone: "destructive",
      headline:
        input.phase === "gateClosed" && /rolled back/i.test(input.gateIssue.title)
          ? resolve(msg("Rolled back"))
          : resolve(msg("Blocked")),
      detail: input.gateIssue.title,
    };
  if (input.reopenToCheckInstall)
    return { tone: "warning", kind: "review", headline: resolve(msg("Status unknown")), ...detail };
  if (input.progress?.active)
    return {
      tone: "warning",
      headline:
        input.lastStep === "download"
          ? resolve(msg("Downloading"))
          : input.progress.restarting
            ? resolve(msg("Restarting"))
            : resolve(msg("Installing")),
      ...detail,
    };
  switch (input.phase) {
    case "verified":
      return {
        tone: "success",
        headline: resolve(msg("Updated")),
        detail: input.earlierAttemptFailed
          ? resolve(msg("Verified on this build (earlier attempt failed)"))
          : resolve(msg("Verified on this build")),
      };
    case "committedGatePending":
      return {
        tone: "warning",
        headline: resolve(msg("Restarting")),
        detail: resolve(msg("Checking after restart")),
      };
    case "staged":
      return {
        tone: "warning",
        headline: resolve(msg("Downloaded")),
        detail: text?.replace(/^Downloaded · /, "") ?? resolve(msg("Ready to install")),
      };
    case "installing":
      return { tone: "warning", headline: resolve(msg("Installing")), ...detail };
    case "downloading":
    case "verifying":
      return { tone: "warning", headline: resolve(msg("Downloading")), ...detail };
    case "stop-requested":
      return { tone: "warning", headline: resolve(msg("Stopping")), ...detail };
    case "stopped":
      return {
        tone: "warning",
        headline: resolve(msg("Stopped")),
        detail: resolve(msg("Nothing installed")),
      };
    case "held":
      return {
        tone: "warning",
        kind: "review",
        headline: resolve(msg("Status unknown")),
        ...detail,
      };
    case "rolled-back":
      return { tone: "destructive", headline: resolve(msg("Rolled back")), ...detail };
    case "interrupted":
    case "failed":
    case "refused":
    case "blocked":
      return {
        tone: "destructive",
        headline:
          input.lastStep === "install"
            ? resolve(msg("Install failed"))
            : resolve(msg("Didn't update")),
        ...detail,
      };
    case "preview":
      return {
        tone: "warning",
        headline: resolve(msg("Lagging behind")),
        detail: resolve(msg("Update available · Laptop goes first")),
      };
    default:
      return {
        tone: "warning",
        kind: "review",
        headline: resolve(msg("Status unknown")),
        ...detail,
      };
  }
}

export type PlanState = "available" | "active" | "finished" | "canceled" | "recovery";

export function planStatus(
  input: {
    readonly preview: boolean;
    readonly archived: boolean;
    readonly cancelled: boolean;
    readonly complete: boolean;
    readonly recoveryNeeded: boolean;
  },
  resolve: MessageResolver = m,
): { readonly state: PlanState; readonly label: string; readonly tone: StatusTone } {
  if (input.preview) return { state: "available", label: resolve(msg("Available")), tone: "info" };
  if (input.archived && input.cancelled)
    return { state: "canceled", label: resolve(msg("Canceled")), tone: "warning" };
  if (input.recoveryNeeded)
    return { state: "recovery", label: resolve(msg("Recovery needed")), tone: "warning" };
  if (input.archived || input.complete)
    return { state: "finished", label: resolve(msg("Finished")), tone: "success" };
  return { state: "active", label: resolve(msg("Active")), tone: "info" };
}

/** A canceled plan in plain words: what updated, what never ran and what still needs a look. */
export function canceledPlanSummary(
  summaries: readonly StatusSummary[],
  resolve: MessageResolver = m,
) {
  const count = (match: (summary: StatusSummary) => boolean) => summaries.filter(match).length;
  const updated = count((s) => s.tone === "success");
  const skipped = count((s) => s.kind === "skipped");
  const review = count((s) => s.kind === "review");
  const failed = count((s) => s.tone === "destructive");
  return [
    resolve(msg("Stopped early")),
    ...(updated > 0 ? [resolve(msg`${{ count: updated }} updated`)] : []),
    ...(skipped > 0 ? [resolve(msg`${{ count: skipped }} didn't run`)] : []),
    ...(failed > 0 ? [resolve(msg`${{ count: failed }} didn't update`)] : []),
    ...(review > 0
      ? [
          resolve(
            msg`${plural(
              { count: review },
              {
                one: part`${{ count: review }} needs review`,
                other: part`${{ count: review }} need review`,
              },
            )}`,
          ),
        ]
      : []),
  ].join(" · ");
}
