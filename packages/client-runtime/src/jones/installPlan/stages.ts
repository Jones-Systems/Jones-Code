import { mSource, msg, type M } from "gt-i18n";
import type {
  JonesInstallPlanDevice,
  JonesInstallPlanHostOperation,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateProgress, JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { deviceActiveOperations, hasUnconfirmedLauncherOutcome } from "./model.ts";
import {
  installProgressView,
  type InstallProgressStepView,
  type InstallProgressView,
} from "./progress.ts";

export type StageKey = "setup" | "download" | "install";

export type StageStatus = "pending" | "active" | "done" | "failed" | "held" | "skipped";

/**
 * Where a stage's steps came from. `live` is the host's current record, `history` its archived
 * record for a finished operation, `plan` steps derived from the plan ledger, and `unavailable`
 * means only the ledger's receipt summary exists.
 */
export type StageStepsSource = "live" | "history" | "plan" | "unavailable";

export type StageSkipReason = "not-needed" | "already-staged" | "newer-build";

/** What the step list renderer needs; a host record's `InstallProgressView` satisfies it. */
export type StageStepsView = Pick<
  InstallProgressView,
  | "phase"
  | "active"
  | "outcomeUnconfirmed"
  | "stepIndex"
  | "stepCount"
  | "stepKey"
  | "stepLabel"
  | "stepStartedAt"
  | "skewMs"
  | "steps"
  | "error"
>;

export const STEP_TIMINGS_NOT_RECORDED = msg("Step timings not recorded by this host version");
export const STEP_DETAILS_NOT_RETAINED = msg("Step details no longer retained");
const STEP_DETAILS_AWAIT_DEVICE = msg("Step details need fresh status from this device");

/** What waiting on a device's setup confirmation looks like, for last-heard and expiry text. */
export interface SetupWaitView {
  readonly label: string;
  /** Plan-clock epoch milliseconds when the setup request was reserved. */
  readonly sentAt: number;
  /** When the reservation lapses if the device never confirms. */
  readonly expiresAt: number;
  readonly expired: boolean;
  /** When this client last heard the device, if ever. */
  readonly lastHeardAt?: number;
}

export interface StageView {
  readonly key: StageKey;
  readonly status: StageStatus;
  readonly operationId?: string;
  /** Epoch milliseconds, on the host clock for host records and the plan clock otherwise. */
  readonly startedAt?: number;
  readonly durationMs?: number;
  /** Host clock minus client clock for this stage's own timer; zero for plan-clock times. */
  readonly skewMs: number;
  readonly steps: readonly InstallProgressStepView[];
  readonly stepsSource: StageStepsSource;
  /** The record the steps render from: a host record, or one derived from the plan for Setup. */
  readonly view?: StageStepsView;
  /** A host receipt or step error; Setup derives its own from the plan's directive outcome. */
  readonly error?: { readonly code: string; readonly message: string };
  readonly skipped?: StageSkipReason;
  /** Why the steps are missing, or what to show instead of a step list. */
  readonly note?: string;
  readonly setupWait?: SetupWaitView;
}

export interface StageTimelineView {
  readonly stages: readonly StageView[];
  /** The stage to show first: the running one, else the latest with data. */
  readonly defaultStage: StageKey;
}

const STAGE_STEP: Record<StageKey, JonesInstallPlanHostOperation["step"]> = {
  setup: "directive",
  download: "download",
  install: "install",
};

const REFUSAL_TEXT = {
  binding: msg("The setup no longer matches this device."),
  "not-enrolled": msg("This device is not enrolled to follow Laptop."),
  "bootstrap-required": msg("This device needs a qualified runtime before it can update."),
  conflict: msg("Another setup is already pending on this device."),
  storage: msg("The device could not store the setup."),
} as const;

function epoch(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function span(from: number | undefined, to: number | undefined): number | undefined {
  return from === undefined || to === undefined ? undefined : Math.max(0, to - from);
}

function leaseLive(operation: JonesInstallPlanHostOperation, now: number): boolean {
  return (epoch(operation.lease.leaseUntil) ?? Number.NEGATIVE_INFINITY) > now;
}

function setupStage(
  device: JonesInstallPlanDevice,
  operation: JonesInstallPlanHostOperation,
  heardAt: number | undefined,
  now: number,
  resolve: M,
): StageView {
  const sentAt = epoch(operation.lease.reservedAt);
  const expiresAt = epoch(operation.lease.leaseUntil) ?? Number.NaN;
  const settledAt =
    epoch(operation.directive?.observedAt) ?? epoch(operation.directiveFence?.observedAt);
  const live = leaseLive(operation, now);
  const waiting = settledAt === undefined && operation.directiveFence === undefined;
  const expired = waiting && !live;
  const name = device.label;
  const sent: InstallProgressStepView = {
    key: "setup-sent",
    label: resolve(msg`Setup sent to ${{ name }}`),
    status: "done",
  };
  const waited: InstallProgressStepView = {
    key: "setup-confirm",
    label: resolve(msg`Waiting for ${{ name }} to confirm`),
    status: waiting ? (expired ? "unconfirmed" : "current") : "done",
    ...(waiting ? {} : durationOf(span(sentAt, settledAt))),
  };
  const applied = operation.directive?.kind === "applied";
  const refused = operation.directive?.kind === "refused" ? operation.directive : undefined;
  const fence = operation.directiveFence;
  const outcome: InstallProgressStepView = {
    key: "setup-applied",
    label: applied
      ? resolve(msg("Host applied setup"))
      : refused !== undefined
        ? resolve(msg("Host refused setup"))
        : fence?.outcome === "fenced"
          ? resolve(msg("Old setup voided"))
          : fence?.outcome === "superseded"
            ? resolve(msg("A later setup replaced this one"))
            : resolve(msg("Host applies setup")),
    status: applied ? "done" : refused !== undefined || fence !== undefined ? "failed" : "pending",
  };
  const error = refused
    ? {
        code: `setup-${refused.reason}`,
        message: refused.message.trim() || resolve(REFUSAL_TEXT[refused.reason]),
      }
    : fence?.outcome === "fenced"
      ? { code: "setup-fenced", message: resolve(msg("The device will never apply this setup.")) }
      : fence?.outcome === "superseded"
        ? {
            code: "setup-superseded",
            message: resolve(msg("The host confirmed a later setup replaced this one.")),
          }
        : expired
          ? {
              code: "setup-unconfirmed",
              message: resolve(
                msg("The device has not confirmed this setup and its request has expired."),
              ),
            }
          : undefined;
  const status: StageStatus = applied
    ? "done"
    : refused !== undefined || fence !== undefined
      ? "failed"
      : live
        ? "active"
        : "held";
  const steps = [sent, waited, outcome];
  const current = waiting ? 2 : 3;
  return {
    key: "setup",
    status,
    operationId: operation.operationId,
    ...(sentAt === undefined ? {} : { startedAt: sentAt }),
    ...(status === "active" || status === "held" ? {} : durationOf(span(sentAt, settledAt))),
    skewMs: 0,
    steps,
    stepsSource: "plan",
    view: {
      phase:
        status === "done" ? "done" : status === "active" || status === "held" ? "prep" : "failed",
      active: status === "active",
      outcomeUnconfirmed: false,
      stepIndex: current,
      stepCount: steps.length,
      stepKey: steps[current - 1]!.key,
      stepLabel: steps[current - 1]!.label,
      stepStartedAt: sentAt ?? Number.NaN,
      skewMs: 0,
      steps,
      ...(error === undefined ? {} : { error }),
    },
    ...(error === undefined ? {} : { error }),
    ...(waiting && !Number.isNaN(expiresAt) && sentAt !== undefined
      ? {
          setupWait: {
            label: device.label,
            sentAt,
            expiresAt,
            expired,
            ...(heardAt === undefined ? {} : { lastHeardAt: heardAt }),
          },
        }
      : {}),
  };
}

function durationOf(durationMs: number | undefined) {
  return durationMs === undefined ? {} : { durationMs };
}

/** A receipt phase's stage status. The ledger decides this; host step records only add detail. */
function receiptStatus(operation: JonesInstallPlanHostOperation, now: number): StageStatus {
  const receipt = operation.receipt;
  if (receipt === undefined) return leaseLive(operation, now) ? "active" : "held";
  if (hasUnconfirmedLauncherOutcome(receipt)) return "held";
  switch (receipt.phase) {
    case "accepted":
    case "running":
    case "stop-requested":
    case "adopting":
    case "handed-off":
      return "active";
    case "held":
    case "fenced":
      return "held";
    case "completed":
      return "done";
    default:
      return "failed";
  }
}

function recordFor(
  state: JonesUpdateState | null | undefined,
  operationId: string,
): { readonly record: JonesUpdateProgress; readonly source: "live" | "history" } | undefined {
  if (state === null || state === undefined) return undefined;
  if (state.progress?.operationId === operationId)
    return { record: state.progress, source: "live" };
  const archived = state.progressHistory?.find((entry) => entry.operationId === operationId);
  return archived === undefined ? undefined : { record: archived, source: "history" };
}

/** The host's record agrees with the ledger's verdict, so its steps may stand for the stage. */
function recordAgrees(status: StageStatus, view: InstallProgressView): boolean {
  switch (status) {
    case "active":
      return view.active;
    case "done":
      return view.phase === "done";
    case "failed":
      return view.phase === "failed" || view.phase === "done";
    default:
      return true;
  }
}

function receiptError(receipt: JonesOperationReceipt | undefined) {
  return receipt?.code === undefined && receipt?.message === undefined
    ? undefined
    : {
        code: receipt?.code ?? "operation",
        message: receipt?.message ?? receipt?.code ?? "",
      };
}

function hostStage(
  stage: "download" | "install",
  operation: JonesInstallPlanHostOperation,
  state: JonesUpdateState | null | undefined,
  receivedAt: number | undefined,
  now: number,
  resolve: M,
): StageView {
  const receipt = operation.receipt;
  const found = recordFor(state, operation.operationId);
  const view = found === undefined ? undefined : installProgressView(found.record, receivedAt);
  const ledger = receiptStatus(operation, now);
  // The host reporting no launcher outcome leaves a running ledger entry unconfirmed.
  const status =
    view?.outcomeUnconfirmed === true && (ledger === "active" || ledger === "held")
      ? "held"
      : ledger;
  const usable = found !== undefined && view !== undefined && recordAgrees(status, view);
  const startedAt =
    usable && view !== undefined
      ? Date.parse(found.record.startedAt)
      : (epoch(receipt?.acceptedAt) ?? epoch(operation.lease.reservedAt));
  const finished = status === "done" || status === "failed";
  const ended = usable ? Date.parse(found.record.updatedAt) : epoch(receipt?.updatedAt);
  const retained = state?.capability.progressHistory === 1;
  const note = usable
    ? undefined
    : status === "active" || status === "held"
      ? undefined
      : resolve(
          state === null || state === undefined
            ? STEP_DETAILS_AWAIT_DEVICE
            : retained
              ? STEP_DETAILS_NOT_RETAINED
              : STEP_TIMINGS_NOT_RECORDED,
        );
  const error =
    usable && view?.error !== undefined
      ? view.error
      : status === "failed" || status === "held"
        ? receiptError(receipt)
        : undefined;
  return {
    key: stage,
    status,
    operationId: operation.operationId,
    ...(startedAt === undefined || !Number.isFinite(startedAt) ? {} : { startedAt }),
    ...(finished && Number.isFinite(startedAt) ? durationOf(span(startedAt, ended)) : {}),
    skewMs: usable && view !== undefined ? view.skewMs : 0,
    steps: usable && view !== undefined ? view.steps : [],
    stepsSource: usable && found !== undefined ? found.source : "unavailable",
    ...(usable && view !== undefined ? { view } : {}),
    ...(error === undefined ? {} : { error }),
    ...(note === undefined ? {} : { note }),
  };
}

function unstarted(key: StageKey, skipped?: StageSkipReason): StageView {
  return {
    key,
    status: skipped === undefined ? "pending" : "skipped",
    skewMs: 0,
    steps: [],
    stepsSource: "unavailable",
    ...(skipped === undefined ? {} : { skipped }),
  };
}

/**
 * A device's Setup, Download and Install stages from the plan's latest operation of each kind.
 * Steps come from the host's live record, else its archived record of that same operation.
 * `now` bounds an unanswered lease; `targetSource` lets a host already holding that build skip Download.
 */
export function deviceStageTimeline(
  device: JonesInstallPlanDevice,
  state: JonesUpdateState | null | undefined,
  receivedAt: number | undefined,
  options: {
    readonly now?: number;
    readonly targetSource?: string;
    /** The host already runs a newer build, so its refused download was never needed. */
    readonly runsNewerBuild?: boolean;
    readonly resolve?: M;
  } = {},
): StageTimelineView {
  const now = options.now ?? receivedAt ?? Number.POSITIVE_INFINITY;
  const resolve = options.resolve ?? mSource;
  const operations = deviceActiveOperations(device);
  const latest = (key: StageKey) => operations.findLast((item) => item.step === STAGE_STEP[key]);
  const setup = latest("setup");
  const download = latest("download");
  const install = latest("install");
  const staged =
    options.targetSource !== undefined &&
    state?.stagedHandle !== undefined &&
    state.phase === "staged" &&
    state.provenance?.sourceSha === options.targetSource;
  const stages: StageView[] = [
    setup !== undefined
      ? setupStage(device, setup, receivedAt, now, resolve)
      : unstarted(
          "setup",
          device.route !== "follower-operations" || download !== undefined || install !== undefined
            ? "not-needed"
            : undefined,
        ),
    options.runsNewerBuild === true
      ? unstarted("download", "newer-build")
      : download !== undefined
        ? hostStage("download", download, state, receivedAt, now, resolve)
        : unstarted("download", install !== undefined || staged ? "already-staged" : undefined),
    install !== undefined
      ? hostStage("install", install, state, receivedAt, now, resolve)
      : unstarted("install"),
  ];
  const running = stages.find((stage) => stage.status === "active");
  const withData = stages.findLast(
    (stage) => stage.status !== "pending" && stage.status !== "skipped",
  );
  return {
    stages,
    defaultStage: (
      running ??
      withData ??
      stages.find((stage) => stage.status !== "skipped") ??
      stages[0]!
    ).key,
  };
}
