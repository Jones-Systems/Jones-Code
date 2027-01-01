import type { M } from "gt-i18n";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type {
  JonesInstallPlan,
  JonesInstallPlanDevice,
  JonesInstallPlanLaptop,
  JonesInstallPlanLaptopEvidence,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesRecoveryPreflight } from "@t3tools/contracts/jones/jonesOperations";
import { jonesDownloadProgressText, type JonesUpdateObservation } from "../updates/jonesUpdates.ts";
import { jonesTargetStatus } from "../updates/targetStatus.ts";
import {
  deviceHasPriorInstallForLatestDownload,
  deviceHasRecoveryDuty,
  deviceLedgerState,
  deviceSettled,
  matchesPlanTarget,
  nextRunnerStep,
  planCompletion,
  planHasLaptopRecoveryDuty,
  deviceStateWithRunningTarget,
  deviceActiveOperations,
  deviceStagedReceipt,
  deviceSelectionLocked,
  hasUnconfirmedLauncherOutcome,
  operationHasUnverifiedUnsupported,
  operationOutstanding,
  isPlanComplete,
  type InstallPlanDeviceState,
} from "./model.ts";
import { installProgressView, progressForOperation, type InstallProgressView } from "./progress.ts";
import { deviceStageTimeline } from "./stages.ts";

const copy: Record<InstallPlanDeviceState, string> = {
  removed: "Removed · never started",
  "not-started": "Not started · Laptop didn't update",
  queued: "Waits for Laptop",
  directive: "Getting device ready…",
  reserved: "Starting…",
  downloading: "Downloading…",
  "stop-requested": "Stop requested…",
  verifying: "Checking download · can't stop now",
  installing: "Installing · restarting",
  staged: "Downloaded · install when ready",
  done: "Updated · verified",
  "updated-elsewhere": "Already on the selected source",
  stopped: "Stopped · nothing installed",
  ended: "Stopped",
  "not-updated": "Not updated",
  "rolled-back": "Rolled back",
  blocked: "Didn't finish",
  held: "Stop not confirmed",
  unknown: "Not confirmed",
  fenced: "Waiting for a new download reservation",
};

export type InstallSessionAccess =
  | "granted"
  | "checking"
  | "check_failed"
  | "signed_out"
  | "scope_missing";
export type FleetStatusReadState = "pending" | "ready" | "failed";

export interface InstallPlanDeviceObservation {
  readonly observation: JonesUpdateObservation;
  readonly fleetStatus?: FleetHostStatus | null;
  readonly canOperate: boolean;
  readonly sessionAccess?: InstallSessionAccess;
  readonly fleetStatusState?: FleetStatusReadState;
}

/** Ledger states whose own text must stay visible over host step progress. */
const LEDGER_TEXT_WINS = new Set<InstallPlanDeviceState>([
  "held",
  "unknown",
  "stop-requested",
  "fenced",
  "updated-elsewhere",
]);
const RUNS_NEWER_BUILD_TEXT = "Already on a newer build than this plan";
const ALREADY_RUNNING_TEXT = "Downloaded · already running this build";

function rowProgress(
  observation: JonesUpdateObservation | undefined,
  latestOperationId: string | undefined,
  planless: boolean,
  resolve: M | undefined,
): InstallProgressView | undefined {
  const progress = progressForOperation(observation?.state?.progress, latestOperationId, planless);
  const downloadText =
    observation?.freshness === "fresh"
      ? jonesDownloadProgressText(observation.state, resolve)
      : undefined;
  return progress === undefined
    ? undefined
    : installProgressView(progress, observation?.heardAt, downloadText);
}

function settledInstallProgress(progress: InstallProgressView | undefined, committed: boolean) {
  if (progress?.kind !== "install") return undefined;
  const matches = committed
    ? progress.phase === "done"
    : progress.phase === "failed" && !progress.outcomeUnconfirmed;
  return matches ? progress : undefined;
}

export function laptopGateIssue(laptop: JonesInstallPlanLaptop) {
  const closed = laptop.gateClosed;
  if (closed === undefined) return undefined;
  if (laptop.gatePause === true && closed.reason === "blocked")
    return {
      phase: "gatePaused",
      title: "Laptop verification paused",
      reason: "Could not recheck the verified Laptop build. Other devices are paused.",
    } as const;
  const messages = {
    changed: { title: "Laptop changed", reason: "Laptop no longer matches the verified build." },
    blocked: {
      title: "Laptop verification blocked",
      reason: "Laptop reported a verification block.",
    },
    "rolled-back": {
      title: "Laptop rolled back",
      reason: "Laptop returned to the previous build.",
    },
  };
  return { phase: "gateClosed", ...messages[closed.reason] } as const;
}

export function laptopInstallNeedsReopen(
  plan: JonesInstallPlan | null | undefined,
  evidence: JonesInstallPlanLaptopEvidence,
): boolean {
  const operation = plan?.laptop.operations.at(-1);
  const status = operation?.result?.status;
  return (
    evidence.reopenToCheckInstall === true &&
    evidence.environmentId === plan?.laptop.environmentId &&
    operation?.step === "install" &&
    (status === undefined || status === "running" || status === "held")
  );
}

/**
 * The plan's download was refused because this host already runs a newer build. Only the host's
 * own ancestry evidence counts; a refusal without it may be a real failure.
 */
function refusedForNewerBuild(
  plan: JonesInstallPlan,
  device: JonesInstallPlanDevice,
  latest: JonesInstallPlanDevice["operations"][number] | undefined,
  fleetStatus: FleetHostStatus | null | undefined,
): boolean {
  if (latest?.step !== "download") return false;
  // The host compared both builds itself before it answered with this code.
  if (latest.receipt?.code === "target-older-than-installed") return true;
  return (
    latest.receipt?.phase === "refused" &&
    latest.receipt.code === "admission-route-changed" &&
    fleetStatus?.environmentId === device.environmentId &&
    fleetStatus.enrollment?.enrollmentId === device.enrollmentId &&
    fleetStatus.follower?.state === "waiting-for-leader" &&
    fleetStatus.follower.newerThanSource === plan.target.sourceSha
  );
}

type ActiveWork = "install" | "download" | undefined;
function activeWork(phase: string, progress: InstallProgressView | undefined): ActiveWork {
  if (progress?.active) return progress.kind;
  if (phase === "installing") return "install";
  if (phase === "downloading" || phase === "verifying") return "download";
  return undefined;
}

function queuedDeviceReason(
  plan: JonesInstallPlan,
  device: JonesInstallPlanDevice,
  observed: InstallPlanDeviceObservation | undefined,
  now: number,
): string | undefined {
  if (observed === undefined) return "Waiting for fresh device status.";
  const step = nextRunnerStep(plan, device, observed.observation, observed.fleetStatus, now);
  if (step.kind === "wait") return step.reason;
  if (!observed.canOperate) return "Update permission is unavailable for this device.";
  if (step.kind === "claim-directive") return "Queued for update setup";
  if (step.kind === "claim-download") return "Queued for download";
  return undefined;
}

export function installPlanPresentation(
  state: JonesInstallPlanState,
  options: {
    readonly now: number;
    readonly devices?: ReadonlyMap<EnvironmentId, InstallPlanDeviceObservation>;
    readonly laptop?: JonesUpdateObservation;
    /** The plan is a local preview with no ledger, so any host progress is shown. */
    readonly planless?: boolean;
    /** Resolves stage copy; defaults to the English source text. */
    readonly resolve?: M;
  },
) {
  const planless = options.planless === true;
  const plan = state.current ?? state.last;
  const readOnly = state.readOnly !== undefined || state.current === null;
  if (plan === null)
    return {
      plan: null,
      readOnly,
      rows: [],
      complete: false,
      headerDoneVisible: false,
      gateText: "Others wait until Laptop is updated and verified.",
      summary: "No update plan",
    };
  const closed = plan.dismissedAt !== undefined || plan.supersededAt !== undefined;
  const nativeGate = plan.laptop.gate !== undefined && plan.laptop.gateClosed === undefined;
  const rows = plan.devices.map((device) => {
    const observed = options.devices?.get(device.environmentId);
    const status =
      observed === undefined
        ? undefined
        : jonesTargetStatus(observed.observation, {
            canOperate: observed.canOperate,
            targetSource: plan.target.sourceSha,
            planId: plan.planId,
          });
    const canRecover =
      !readOnly &&
      device.membership === "selected" &&
      !device.abandoning &&
      observed?.observation.freshness === "fresh" &&
      observed.canOperate &&
      observed.observation.state?.capability.operations === 1;
    const mutable = canRecover && nativeGate;
    const operations = deviceActiveOperations(device);
    const latest = operations.find(operationOutstanding) ?? operations.at(-1);
    const setupUnconfirmed = latest?.step === "directive" && operationOutstanding(latest);
    const lastDownload = operations.findLast((o) => o.step === "download");
    const receipt = latest?.receipt;
    const ownedStage = deviceStagedReceipt(operations)?.staged;
    const appliedDirective = operations.findLast((op) => op.directive?.kind === "applied");
    const recoveredDownload =
      receipt?.code === "cleanup-recovered" &&
      receipt.jobId !== undefined &&
      (receipt.phase === "interrupted" || receipt.phase === "stopped");
    const retryDownload =
      latest?.step === "download" &&
      (recoveredDownload || receipt?.phase === "failed" || receipt?.phase === "refused");
    const retryInstall =
      latest?.step === "install" &&
      ["failed", "refused", "rolled-back"].includes(receipt?.phase ?? "");
    const stage = lastDownload?.receipt?.staged;
    const hostState = observed?.observation.state;
    const confirmedInstall = device.operations.some(
      ({ step, operationId, receipt }) =>
        step === "install" &&
        receipt?.phase === "completed" &&
        receipt.updateId === operationId &&
        receipt.outcome?.status === "committed",
    );
    const reportedProgress = rowProgress(
      observed?.observation,
      latest?.operationId,
      planless,
      options.resolve,
    );
    const pendingAttempt = latest !== undefined && operationOutstanding(latest);
    const installSettled = latest?.step === "install" && !pendingAttempt;
    const launcherRejected = receipt?.code === "launcher-rejected";
    const launcherOutcomeUnconfirmed =
      latest?.step === "install" &&
      !installSettled &&
      (hasUnconfirmedLauncherOutcome(receipt) ||
        reportedProgress?.outcomeUnconfirmed === true ||
        reportedProgress?.phase === "done");
    const explicitInstallOutcome =
      installSettled &&
      (receipt?.outcome !== undefined || receipt?.phase === "blocked" || launcherRejected);
    const progress = installSettled
      ? settledInstallProgress(reportedProgress, receipt?.phase === "completed")
      : (launcherOutcomeUnconfirmed && !reportedProgress?.outcomeUnconfirmed) ||
          (receipt !== undefined && !pendingAttempt && reportedProgress?.active)
        ? undefined
        : reportedProgress;
    const matchesTarget = matchesPlanTarget(plan, device, hostState);
    const runningTarget = observed?.observation.freshness === "fresh" && matchesTarget;
    const targetBuildRunning = !confirmedInstall && runningTarget;
    const ledgerPhase = deviceLedgerState(plan, device, options.now);
    const phase = deviceStateWithRunningTarget(plan, device, runningTarget, options.now);
    const independentRunningTarget = phase === "updated-elsewhere" && phase !== ledgerPhase;
    const runsNewerBuild =
      phase === "not-updated" && refusedForNewerBuild(plan, device, latest, observed?.fleetStatus);
    const queueReason =
      !closed && nativeGate && (phase === "queued" || phase === "fenced")
        ? readOnly
          ? "Scheduling unavailable"
          : queuedDeviceReason(plan, device, observed, options.now)
        : undefined;
    const heardAt = observed?.observation.heardAt;
    const cachedTarget =
      observed?.observation.freshness !== "fresh" &&
      matchesTarget &&
      heardAt !== undefined &&
      Number.isFinite(heardAt);
    const cachedAt = cachedTarget
      ? heardAt
      : ledgerPhase === "rolled-back"
        ? device.verifiedElsewhere?.observedAt
        : undefined;
    const sourceText = runningTarget
      ? launcherOutcomeUnconfirmed
        ? "Running the selected source"
        : "Updated · running the selected source"
      : cachedAt !== undefined
        ? `Last confirmed running the selected source · ${relativeAge(cachedAt, options.now)}`
        : undefined;
    const sourceHeadline =
      runningTarget && independentRunningTarget && ledgerPhase !== "rolled-back";
    const matchingRetryStage =
      lastDownload?.receipt?.phase === "completed" &&
      stage !== undefined &&
      stage.stagedHandle === hostState?.stagedHandle &&
      stage.sourceSha === plan.target.sourceSha &&
      stage.sourceTree === plan.target.sourceTree &&
      hostState.provenance?.sourceSha === stage.sourceSha &&
      hostState.provenance.sourceTree === stage.sourceTree;
    let text = copy[ledgerPhase];
    if (ledgerPhase === "queued") {
      if (closed)
        text =
          appliedDirective === undefined
            ? "Not started · scheduling closed"
            : "Setup confirmed · download not started";
      else if (queueReason !== undefined) text = queueReason;
    }
    if (closed && ledgerPhase === "fenced") text = "Original request fenced";
    if (closed && ledgerPhase === "staged") text = "Downloaded · staged files kept";
    if (ledgerPhase === "removed" && device.operations.length > 0)
      text =
        device.stageReplacement === undefined
          ? "Removed · earlier attempts kept"
          : "Removed · replacement kept";
    if (
      latest?.step === "download" &&
      latest.receipt?.phase === "refused" &&
      !operationHasUnverifiedUnsupported(latest)
    )
      text = "Download request did not start";
    if (setupUnconfirmed)
      text =
        closed || ledgerPhase === "unknown"
          ? "Update setup unconfirmed"
          : `Getting ${device.label} ready…`;
    if (ledgerPhase === "ended")
      text =
        lastDownload?.receipt?.staged !== undefined &&
        observed?.observation.freshness === "fresh" &&
        observed.observation.state?.stagedHandle === lastDownload?.receipt?.staged?.stagedHandle
          ? "Stopped · kept staged files"
          : "Stopped · nothing installed";
    if (ledgerPhase === "held" && receipt?.code === "cleanup-unconfirmed")
      text = "Cleanup unconfirmed";
    else if (
      ["held", "blocked", "not-updated"].includes(ledgerPhase) &&
      latest?.receipt?.code !== undefined
    )
      text += ` · ${latest.receipt.code}`;
    const alreadyRunning =
      phase === "staged" &&
      observed?.observation.freshness === "fresh" &&
      hostState?.stagedAlreadyRunning === true;
    const autoInstall = device.autoInstall === true;
    const autoInstallActive =
      autoInstall &&
      !closed &&
      !device.abandoning &&
      device.ended === undefined &&
      device.verifiedElsewhere === undefined &&
      !deviceHasPriorInstallForLatestDownload(device);
    if (phase === "staged" && autoInstallActive && !alreadyRunning && !closed && nativeGate)
      text = "Downloaded · auto-installing…";
    if (alreadyRunning) text = ALREADY_RUNNING_TEXT;
    if (launcherRejected) text = "Install request did not start";
    else if (latest?.step === "install" && ["failed", "interrupted"].includes(receipt?.phase ?? ""))
      text = "Install didn't finish";
    const attemptText =
      independentRunningTarget && launcherOutcomeUnconfirmed
        ? "This plan’s launcher outcome remains unconfirmed."
        : independentRunningTarget && ledgerPhase !== "rolled-back" && latest !== undefined
          ? `This plan's attempt: ${text}${receipt?.code !== undefined && !text.endsWith(receipt.code) ? ` · ${receipt.code}` : ""}`
          : undefined;
    if (
      progress?.text !== undefined &&
      !explicitInstallOutcome &&
      !launcherRejected &&
      !LEDGER_TEXT_WINS.has(phase) &&
      (receipt === undefined || pendingAttempt || observed?.observation.freshness === "fresh")
    )
      text = progress.text;
    if (runsNewerBuild) text = RUNS_NEWER_BUILD_TEXT;
    if (launcherOutcomeUnconfirmed && phase !== "updated-elsewhere")
      text = progress?.text ?? "Install outcome unconfirmed";
    if (sourceHeadline && sourceText !== undefined) text = sourceText;
    else if (independentRunningTarget && ledgerPhase !== "rolled-back")
      text = "Verified running the selected source";
    return {
      attemptText,
      sourceText: sourceHeadline ? undefined : sourceText,
      environmentId: device.environmentId,
      label: device.label,
      autoInstall,
      autoInstallActive,
      phase,
      copyKey: `device.${phase}`,
      text,
      queueReason,
      setupUnconfirmed,
      hasRecoveryDuty: deviceHasRecoveryDuty(device),
      targetBuildRunning,
      /** Fresh status shows this exact target source running, whatever this plan's ledger says. */
      runningTarget,
      /** The host refused this plan's download because its own build is newer; it waits. */
      runsNewerBuild,
      /** The latest attempt's raw receipt code, for technical details rather than the status line. */
      ...(receipt?.code === undefined ? {} : { code: receipt.code }),
      launcherOutcomeUnconfirmed,
      downloadLabel: retryDownload ? "Retry download" : `Download on ${device.label}`,
      installLabel: retryInstall ? "Retry install" : `Install on ${device.label}`,
      settled: phase === "updated-elsewhere" || deviceSettled(plan, device),
      status,
      activeWork:
        sourceHeadline || launcherOutcomeUnconfirmed ? undefined : activeWork(phase, progress),
      ...(progress === undefined ? {} : { progress }),
      /** Setup, Download and Install, each with the steps the host or plan can still show. */
      stages: deviceStageTimeline(device, hostState, observed?.observation.heardAt, {
        now: options.now,
        targetSource: plan.target.sourceSha,
        runsNewerBuild,
        ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      }),
      ...(latest === undefined ? {} : { operationId: latest.operationId }),
      actions: {
        remove:
          !readOnly && device.membership === "selected" && !deviceSelectionLocked(plan, device),
        abandon:
          !readOnly &&
          state.view.deviceRecovery === 1 &&
          device.membership === "selected" &&
          operations.length > 0 &&
          observed?.canOperate === true &&
          observed.observation.freshness === "fresh" &&
          !operations.some(operationOutstanding) &&
          !confirmedInstall &&
          (!runningTarget || device.abandoning === true) &&
          (ownedStage === undefined ||
            (runningTarget && device.abandoning === true) ||
            (ownedStage.createdByOperation === true &&
              (hostState?.capability.abandonStage === 1 ||
                (hostState?.stagedHandle !== undefined &&
                  hostState.stagedHandle !== ownedStage.stagedHandle)))) &&
          (appliedDirective === undefined ||
            (observed.fleetStatus?.releasePlanDirective === 1 &&
              (device.abandoning === true ||
                observed.fleetStatus.releasableDirectiveId === appliedDirective.operationId))),
        download:
          mutable &&
          !runsNewerBuild &&
          (["stopped", "not-updated", "fenced"].includes(phase) ||
            (retryInstall && !matchingRetryStage && hostState?.stagedHandle === undefined)) &&
          status?.actions.download === true,
        install:
          mutable &&
          (phase === "staged" || phase === "rolled-back") &&
          !alreadyRunning &&
          status?.actions.install === true &&
          (!retryInstall || matchingRetryStage),
        stop:
          canRecover &&
          phase === "downloading" &&
          latest?.step === "download" &&
          latest?.receipt !== undefined &&
          ["accepted", "running"].includes(latest.receipt.phase) &&
          hostState?.environmentId === device.environmentId &&
          hostState.operation?.operationId === latest.operationId &&
          status?.actions.stop === true,
        end: canRecover && phase === "staged",
        checkAgain: true,
      },
    };
  });
  const laptopOperation = plan.laptop.operations.at(-1);
  const retryLaptopDownload =
    laptopOperation?.step === "download" &&
    ["failed", "refused"].includes(laptopOperation.result?.status ?? "");
  const laptopState = options.laptop?.freshness === "fresh" ? options.laptop.state : null;
  const coldStage =
    !readOnly &&
    laptopOperation === undefined &&
    laptopState?.phase === "staged" &&
    laptopState.stagedHandle !== undefined &&
    laptopState.provenance?.sourceSha === plan.target.sourceSha &&
    laptopState.provenance.sourceTree === plan.target.sourceTree;
  const retryLaptopInstall =
    laptopOperation?.step === "install" &&
    ["failed", "refused", "interrupted", "rolled-back"].includes(
      laptopOperation.result?.status ?? "",
    ) &&
    !state.laptop.activationBlocked &&
    laptopState?.phase === "staged" &&
    laptopState.stagedHandle !== undefined &&
    laptopState.provenance?.sourceSha === plan.target.sourceSha &&
    laptopState.provenance.sourceTree === plan.target.sourceTree;
  const gateIssue = laptopGateIssue(plan.laptop);
  const reopenToCheckInstall = laptopInstallNeedsReopen(plan, state.laptop);
  const laptopPhase =
    gateIssue?.phase ??
    (plan.laptop.gate !== undefined ||
    (plan.cancelled === true && laptopOperation?.result?.status === "committed")
      ? "verified"
      : laptopOperation?.result?.status === "committed"
        ? "committedGatePending"
        : laptopOperation?.result?.status === "completed"
          ? "staged"
          : laptopOperation?.result?.status === "running"
            ? laptopOperation.step === "install"
              ? "installing"
              : options.laptop?.freshness === "fresh" && options.laptop.state?.phase === "verifying"
                ? "verifying"
                : "downloading"
            : coldStage
              ? "staged"
              : (laptopOperation?.result?.status ?? "preview"));
  const laptopCopy: Record<string, string> = {
    verified: "Updated · verified",
    committedGatePending: "Checking after restart…",
    staged: "Downloaded · ready to install",
    installing: "Installing · restarting",
    downloading: "Downloading…",
    verifying: "Checking download · can't stop now",
    "stop-requested": "Stopping download…",
    stopped: "Download stopped · nothing installed",
    interrupted: "Download didn't finish · nothing installed",
    held: "Stop not confirmed",
    "rolled-back": `Rolled back · still on ${plan.from.version}`,
    blocked: "Didn't finish",
    failed: "Download didn't finish",
    refused: "Not updated",
    preview: `Goes first · ${plan.target.version} available`,
  };
  const complete = isPlanComplete(plan);
  const laptopAlreadyRunning =
    laptopPhase === "staged" && laptopState?.stagedAlreadyRunning === true;
  const reportedLaptopProgress = rowProgress(
    options.laptop?.freshness === "fresh" ? options.laptop : undefined,
    laptopOperation?.operationId,
    planless,
    options.resolve,
  );
  const laptopCommitted = laptopPhase === "verified" || laptopPhase === "committedGatePending";
  const explicitLaptopOutcome =
    laptopCommitted ||
    (laptopOperation?.step === "install" &&
      ["rolled-back", "blocked", "failed", "refused", "interrupted"].includes(laptopPhase));
  const laptopInstallUnconfirmed =
    reopenToCheckInstall ||
    (laptopOperation?.step === "install" &&
      !explicitLaptopOutcome &&
      (laptopPhase === "held" || reportedLaptopProgress?.phase === "done"));
  const laptopProgress =
    gateIssue !== undefined
      ? undefined
      : explicitLaptopOutcome
        ? settledInstallProgress(reportedLaptopProgress, laptopCommitted)
        : laptopInstallUnconfirmed && !reportedLaptopProgress?.outcomeUnconfirmed
          ? undefined
          : reportedLaptopProgress;
  const laptopText =
    gateIssue !== undefined
      ? gateIssue.title
      : laptopInstallUnconfirmed
        ? (laptopProgress?.text ?? "Install outcome unconfirmed")
        : laptopOperation?.step === "download" && laptopPhase === "refused"
          ? "Download request did not start"
          : laptopOperation?.step === "install" && ["failed", "interrupted"].includes(laptopPhase)
            ? "Install didn't finish"
            : laptopAlreadyRunning
              ? ALREADY_RUNNING_TEXT
              : (laptopCopy[laptopPhase] ?? "Not confirmed");
  const downloadFailure =
    laptopOperation?.step === "download" && (laptopPhase === "failed" || laptopPhase === "held")
      ? laptopOperation.result?.message
      : undefined;
  const laptopDownloadText =
    laptopPhase === "downloading" && laptopState?.provenance?.sourceSha === plan.target.sourceSha
      ? jonesDownloadProgressText(laptopState, options.resolve)
      : undefined;
  const abandoningStage = plan.laptop.stageAbandonment;
  const laptopActions = {
    abandon:
      !readOnly &&
      state.view.deviceRecovery === 1 &&
      plan.laptop.gate === undefined &&
      (!state.laptop.activationBlocked || abandoningStage?.status === "unconfirmed") &&
      laptopState?.stagedHandle !== undefined &&
      plan.laptop.operations.findLast((op) => op.step === "download")?.createdStagedHandle ===
        laptopState.stagedHandle &&
      !plan.laptop.operations.some(
        (op) =>
          op.result === undefined ||
          ["running", "held", "stop-requested"].includes(op.result.status),
      ),
    download:
      !readOnly &&
      ["preview", "stopped", "interrupted", "failed", "refused"].includes(laptopPhase) &&
      laptopState?.capability.download === true &&
      laptopState.stagedHandle === undefined &&
      laptopState.provenance?.sourceSha === plan.target.sourceSha,
    install:
      !readOnly &&
      (abandoningStage === undefined || abandoningStage.status === "retired") &&
      (laptopPhase === "staged" || retryLaptopInstall) &&
      !laptopAlreadyRunning &&
      plan.laptop.gate === undefined &&
      plan.laptop.gateClosed === undefined &&
      laptopState?.capability.install === true &&
      laptopState.stagedHandle !== undefined &&
      laptopState.provenance?.sourceSha === plan.target.sourceSha,
    stop:
      !readOnly &&
      laptopPhase === "downloading" &&
      laptopOperation?.step === "download" &&
      laptopState?.phase === "downloading" &&
      laptopState.capability.operations === 1,
    checkAgain: true,
  };
  const selected = rows.filter(
    (row) =>
      plan.devices.find((d) => d.environmentId === row.environmentId)?.membership === "selected",
  );
  return {
    plan,
    readOnly,
    rows,
    complete,
    headerDoneVisible:
      !readOnly &&
      (complete ||
        planCompletion(
          plan,
          new Map([...(options.devices ?? [])].map(([id, value]) => [id, value.observation])),
          state.view.deviceRecovery === 1,
        ).completable),
    laptop: {
      phase: laptopPhase,
      copyKey: `laptop.${laptopPhase}`,
      text:
        downloadFailure ??
        laptopDownloadText ??
        (laptopProgress?.text !== undefined && !explicitLaptopOutcome && laptopPhase !== "held"
          ? laptopProgress.text
          : laptopText),
      gateIssue,
      reopenToCheckInstall,
      hasRecoveryDuty: planHasLaptopRecoveryDuty(plan),
      downloadLabel: retryLaptopDownload ? "Retry download" : "Download on Laptop",
      actions: laptopActions,
      ...(laptopProgress === undefined ? {} : { progress: laptopProgress }),
      ...(laptopOperation === undefined ? {} : { operationId: laptopOperation.operationId }),
    },
    gateText: "Others wait until Laptop is updated and verified.",
    summary: complete ? "Update plan finished" : planSummary(selected),
  };
}

/** Header summary such as "1 installing · 2 of 3 done". */
export function planSummary(
  rows: readonly { readonly settled: boolean; readonly activeWork: ActiveWork }[],
) {
  const installing = rows.filter((row) => row.activeWork === "install").length;
  const downloading = rows.filter((row) => row.activeWork === "download").length;
  return [
    ...(installing > 0 ? [`${installing} installing`] : []),
    ...(downloading > 0 ? [`${downloading} downloading`] : []),
    `${rows.filter((row) => row.settled).length} of ${rows.length} done`,
  ].join(" · ");
}

export function recoveryPreflightPresentation(preflight: JonesRecoveryPreflight, label: string) {
  return {
    text: preflight.firstInstall
      ? `First install on ${label} · no existing data to back up`
      : "Recovery covers the database, WAL, SHM and required settings.",
    clone: preflight.clone.status === "proved" && preflight.policies.cloneRequired.admissible,
    cloneOrCopy: preflight.policies.cloneOrCopy.admissible,
    reason: preflight.policies.cloneOrCopy.reason ?? preflight.clone.reason,
    stop: true,
  };
}

function relativeAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}
