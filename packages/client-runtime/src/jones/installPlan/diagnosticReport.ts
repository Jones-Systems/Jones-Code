import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesInstallPlan,
  JonesInstallPlanHostOperation,
  JonesInstallPlanLaptopEvidence,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import {
  JonesDiagnosticFleet,
  JonesDiagnosticOperation,
  JonesDiagnosticPlan,
  JonesDiagnosticUpdateState,
  projectInstallDiagnostics,
  safeInstallDiagnosticText as text,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import * as DateTime from "effect/DateTime";
import {
  evaluateDeviceJoinability,
  type JoinBlockedHistory,
  type JoinBlockerCategory,
  type JoinBlockerCode,
} from "./model.ts";
import type { InstallPlanDeviceObservation } from "./presentation.ts";
import type { InstallProgressStepView, InstallProgressView } from "./progress.ts";
import type { StageTimelineView } from "./stages.ts";
import type { StatusPollHealth } from "./statusPoll.ts";

interface RowStatus {
  readonly phase?: string | undefined;
  readonly headline: string;
  readonly detail?: string | undefined;
  readonly tone: string;
  readonly hasRecoveryDuty?: boolean | undefined;
  readonly operationId?: string | undefined;
  readonly progress?: InstallProgressView | undefined;
}

type CleanupInspection = { readonly operationId: string; readonly status: "eligible" | "unproved" };

interface DeviceInput extends RowStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly observation?: InstallPlanDeviceObservation | undefined;
  readonly heardAt?: number | undefined;
  readonly lastObservedAt?: string | undefined;
  readonly stages?: StageTimelineView | undefined;
  readonly cleanupInspection?: CleanupInspection | undefined;
  readonly selectedAttempt?: JonesInstallPlanHostOperation | undefined;
  readonly joinCode?: JoinBlockerCode | undefined;
  readonly joinCategory?: JoinBlockerCategory | undefined;
  readonly joinReason?: string | undefined;
  readonly lastJoinBlock?: JoinBlockedHistory | undefined;
}

interface ReportInput {
  readonly now: number;
  readonly viewKind: "current" | "archive" | "preview";
  readonly headline: string;
  readonly verdict: string;
  readonly detail?: string | undefined;
  readonly plan: JonesInstallPlan;
  readonly laptop: RowStatus & {
    readonly desktop: DesktopUpdateState | null;
    readonly evidence: JonesInstallPlanLaptopEvidence;
    readonly readOnly: boolean;
  };
  readonly devices: readonly DeviceInput[];
  readonly focusedDevice: EnvironmentId | "laptop" | null;
  readonly pollHealth: Readonly<Partial<Record<EnvironmentId, StatusPollHealth>>>;
}

const optionalText = (value: string | undefined) => (value === undefined ? undefined : text(value));
const operation = (value: JonesOperationReceipt | undefined) =>
  projectInstallDiagnostics(JonesDiagnosticOperation, value) ?? null;
const step = ({ key, label, status, durationMs }: InstallProgressStepView) => ({
  key: text(key),
  label: text(label),
  status,
  durationMs,
});
const error = (value: { readonly code: string; readonly message: string } | undefined) =>
  value === undefined ? undefined : { code: text(value.code), message: text(value.message) };
const progress = (value: InstallProgressView | undefined) =>
  value === undefined
    ? null
    : {
        kind: value.kind,
        phase: value.phase,
        operationId: optionalText(value.operationId),
        active: value.active,
        restarting: value.restarting,
        outcomeUnconfirmed: value.outcomeUnconfirmed,
        stepIndex: value.stepIndex,
        stepCount: value.stepCount,
        stepKey: text(value.stepKey),
        stepLabel: text(value.stepLabel),
        stepStartedAt: value.stepStartedAt,
        updatedAt: value.updatedAt,
        skewMs: value.skewMs,
        steps: value.steps.map(step),
        error: error(value.error),
      };
function stages(value: StageTimelineView | undefined) {
  return value === undefined
    ? null
    : {
        defaultStage: value.defaultStage,
        stages: value.stages.map((stage) => ({
          key: stage.key,
          status: stage.status,
          operationId: optionalText(stage.operationId),
          startedAt: stage.startedAt,
          durationMs: stage.durationMs,
          skewMs: stage.skewMs,
          error: error(stage.error),
          skipped: stage.skipped,
          note: optionalText(stage.note),
          setupWait:
            stage.setupWait === undefined
              ? undefined
              : {
                  label: text(stage.setupWait.label),
                  sentAt: stage.setupWait.sentAt,
                  expiresAt: stage.setupWait.expiresAt,
                  expired: stage.setupWait.expired,
                  lastHeardAt: stage.setupWait.lastHeardAt,
                },
          stepsSource: stage.stepsSource,
          steps: stage.steps.map(step),
        })),
      };
}

function cleanup(value: CleanupInspection | undefined, operationId?: string) {
  return value !== undefined && (operationId === undefined || value.operationId === operationId)
    ? { status: value.status, operationId: text(value.operationId) }
    : { status: "not_fetched" as const };
}

function status(row: RowStatus) {
  return {
    phase: optionalText(row.phase) ?? "unavailable",
    verdict: text(row.tone),
    headline: text(row.headline),
    detail: optionalText(row.detail),
    hasRecoveryDuty: row.hasRecoveryDuty ?? false,
    operationId: optionalText(row.operationId),
  };
}

function joinStatus(device: DeviceInput) {
  const { observation, lastJoinBlock } = device;
  const evaluation = evaluateDeviceJoinability(
    observation === undefined ? undefined : { ...observation, environmentId: device.environmentId },
  );
  const blocker = evaluation.selectable ? undefined : evaluation;
  return {
    selectable:
      device.joinCode === undefined && device.joinReason === undefined && evaluation.selectable,
    code: optionalText(device.joinCode ?? blocker?.code),
    category: optionalText(device.joinCategory ?? blocker?.category),
    reason: optionalText(device.joinReason ?? blocker?.reason),
    fleetStatusState: text(
      observation?.fleetStatusState ??
        (observation?.fleetStatus === undefined ? "pending" : "ready"),
    ),
    sessionAccess: optionalText(observation?.sessionAccess),
    lastBlocked:
      lastJoinBlock === undefined
        ? undefined
        : {
            code: text(lastJoinBlock.code),
            category: text(lastJoinBlock.category),
            reason: text(lastJoinBlock.reason),
            firstSeenAt: text(lastJoinBlock.firstSeenAt),
            lastSeenAt: text(lastJoinBlock.lastSeenAt),
            clearedAt: optionalText(lastJoinBlock.clearedAt),
          },
  };
}

function builds(
  safe: typeof JonesDiagnosticUpdateState.Type | undefined,
  staged: boolean,
  version?: string | null,
) {
  return {
    running: {
      version: optionalText(version ?? safe?.currentVersion),
      sourceSha: safe?.installedSource?.sha,
      sourceTree: safe?.installedSource?.tree,
      buildStartedAt: safe?.currentBuildStartedAt,
    },
    offered: (staged ? safe?.alternativeCandidate?.provenance : safe?.provenance) ?? null,
    staged: (staged ? safe?.provenance : undefined) ?? null,
  };
}

function laptopStages(
  operations: NonNullable<typeof JonesDiagnosticPlan.Type>["laptop"]["operations"],
  active: InstallProgressView | undefined,
) {
  const stages = (["download", "install"] as const).map((key) => {
    const attempt = operations.findLast(({ step }) => step === key);
    const shown =
      active?.kind === key && (attempt === undefined || active.operationId === attempt.operationId)
        ? active
        : undefined;
    const result = attempt?.result?.status;
    const status =
      result === "held"
        ? "held"
        : shown?.active || result === "running" || result === "stop-requested"
          ? "active"
          : result === "completed" || result === "committed" || shown?.phase === "done"
            ? "done"
            : shown?.phase === "failed" || (result !== undefined && result !== "stopped")
              ? "failed"
              : result === "stopped"
                ? "skipped"
                : "pending";
    const start = attempt === undefined ? Number.NaN : Date.parse(attempt.requestedAt);
    const end =
      attempt?.result === undefined || status === "active" || status === "held"
        ? Number.NaN
        : Date.parse(attempt.result.at);
    return {
      key,
      status,
      operationId: attempt?.operationId ?? optionalText(shown?.operationId),
      startedAt: Number.isFinite(start) ? start : undefined,
      durationMs: Number.isFinite(end - start) ? Math.max(0, end - start) : undefined,
      error:
        error(shown?.error) ??
        (attempt?.result?.code === undefined || attempt.result.message === undefined
          ? undefined
          : { code: attempt.result.code, message: attempt.result.message }),
      stepsSource: shown === undefined ? "unavailable" : "live",
      steps: shown?.steps.map(step) ?? [],
    };
  });
  return {
    defaultStage:
      stages.find(({ status }) => status === "active")?.key ??
      stages.findLast(({ status }) => status !== "pending")?.key ??
      "download",
    stages,
  };
}

function literalArgument(value: string) {
  return /^[A-Za-z0-9._:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function command(environmentId?: string, operationId?: string) {
  return `t3 jones updates inspect${environmentId === undefined ? "" : ` --device ${literalArgument(environmentId)}`}${operationId === undefined ? "" : ` --operation-id ${literalArgument(operationId)}`}`;
}

function planSummary({
  devices: _devices,
  laptop: _laptop,
  ...summary
}: typeof JonesDiagnosticPlan.Type) {
  return summary;
}

export function buildInstallStatusDiagnosticReport(input: ReportInput) {
  const { plan, now, devices, laptop } = input;
  const projected = projectInstallDiagnostics(JonesDiagnosticPlan, plan);
  const planDevices = projected?.devices;
  const planLaptop = projected?.laptop;
  const target = projected?.target ?? null;
  const laptopState = laptop.desktop?.jones;
  const local = projectInstallDiagnostics(JonesDiagnosticUpdateState, laptopState);
  const laptopBuilds = builds(
    local,
    laptopState?.stagedHandle !== undefined,
    laptop.desktop?.currentVersion,
  );
  const laptopDiagnostic = {
    environmentId: text(plan.laptop.environmentId),
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Stable report label for the agent and CLI.
    label: "Laptop",
    ...status(laptop),
    freshness: laptop.readOnly
      ? "stale"
      : laptop.desktop === null && laptop.evidence.activeVersion === undefined
        ? "unavailable"
        : "fresh",
    heardAt: laptop.evidence.observedAt ? text(laptop.evidence.observedAt) : null,
    lastObservedAt: optionalText(laptop.evidence.observedAt) ?? null,
    builds: {
      ...laptopBuilds,
      target,
      running: {
        ...laptopBuilds.running,
        version: optionalText(laptop.evidence.activeVersion) ?? laptopBuilds.running.version,
        sourceSha: optionalText(laptop.evidence.activeSource) ?? laptopBuilds.running.sourceSha,
        sourceTree: optionalText(laptop.evidence.activeTree) ?? laptopBuilds.running.sourceTree,
      },
      offered:
        laptopBuilds.offered ??
        (laptop.desktop?.availableVersion
          ? { version: text(laptop.desktop.availableVersion) }
          : null),
      staged:
        laptopBuilds.staged ??
        (laptop.desktop?.downloadedVersion
          ? { version: text(laptop.desktop.downloadedVersion) }
          : null),
    },
    progress: progress(laptop.progress),
    hostProgress: local?.progress ?? null,
    progressHistory: local?.progressHistory ?? [],
    stageTimeline: laptopStages(planLaptop?.operations ?? [], laptop.progress),
    retainedOperations: planLaptop?.operations ?? [],
    receipt: operation(laptopState?.operation),
    gate: planLaptop?.gate ?? null,
    gateClosed: planLaptop?.gateClosed ?? null,
    gatePause: planLaptop?.gatePause ?? false,
    stageAbandonment: planLaptop?.stageAbandonment ?? null,
    reopenToCheckInstall: laptop.evidence.reopenToCheckInstall ?? false,
    activationBlocked: laptop.evidence.activationBlocked,
    cleanupInspection: cleanup(undefined),
  };
  const peers = devices.map((device) => {
    const observed = device.observation?.observation;
    const state = observed?.state ?? undefined;
    const member = planDevices?.find(({ environmentId }) => environmentId === device.environmentId);
    const summary = status(device);
    const inspection = cleanup(
      summary.operationId === undefined ? undefined : device.cleanupInspection,
      summary.operationId,
    );
    const update = projectInstallDiagnostics(JonesDiagnosticUpdateState, state);
    return {
      environmentId: text(device.environmentId),
      label: text(device.label),
      ...summary,
      membership: member?.membership ?? "out_of_plan",
      route: member?.route,
      freshness:
        observed?.freshness === "fresh" || observed?.freshness === "stale"
          ? observed.freshness
          : "unavailable",
      heardAt: device.heardAt ?? null,
      lastObservedAt: optionalText(device.lastObservedAt) ?? null,
      builds: { ...builds(update, state?.stagedHandle !== undefined), target },
      stageTimeline: stages(device.stages),
      progress: progress(device.progress),
      hostProgress: update?.progress ?? null,
      progressHistory: update?.progressHistory ?? [],
      retainedOperations: member?.operations ?? [],
      receipt: operation(state?.operation),
      fleet:
        projectInstallDiagnostics(JonesDiagnosticFleet, device.observation?.fleetStatus) ?? null,
      joinStatus: joinStatus(device),
      cleanupInspection: inspection,
      selectedAttempt:
        device.selectedAttempt === undefined
          ? undefined
          : {
              operationId: text(device.selectedAttempt.operationId),
              step: device.selectedAttempt.step,
              receipt: operation(device.selectedAttempt.receipt),
              cleanupInspection: cleanup(
                device.cleanupInspection,
                device.selectedAttempt.operationId,
              ),
            },
    };
  });
  const pollHealth = devices.flatMap(({ environmentId }) => {
    const value = input.pollHealth[environmentId];
    return value === undefined
      ? []
      : [
          {
            environmentId: text(environmentId),
            failures: value.failures,
            lastSuccessAt: value.lastSuccessAt,
          },
        ];
  });
  const context = {
    schema: 1 as const,
    capturedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    viewKind: input.viewKind,
    plan: projected === undefined ? null : planSummary(projected),
  };
  const peerIndex = devices.findIndex(({ environmentId }) => environmentId === input.focusedDevice);
  const focusedPeer = peers[peerIndex];
  if (
    input.focusedDevice === "laptop" ||
    (input.focusedDevice !== null && focusedPeer !== undefined)
  ) {
    const device = focusedPeer ?? laptopDiagnostic;
    const siblings = (
      focusedPeer === undefined
        ? peers
        : [laptopDiagnostic, ...peers.filter((peer) => peer !== focusedPeer)]
    ).map((sibling) => {
      const { environmentId, label, phase, verdict, headline, detail, hasRecoveryDuty } = sibling;
      const join = "joinStatus" in sibling ? sibling.joinStatus : undefined;
      return {
        environmentId,
        label,
        phase,
        verdict,
        headline,
        detail,
        hasRecoveryDuty,
        joinStatus:
          join === undefined
            ? undefined
            : {
                selectable: join.selectable,
                code: join.code,
                category: join.category,
                lastBlocked: join.lastBlocked,
              },
      };
    });
    const operationId =
      focusedPeer?.selectedAttempt?.operationId ??
      device.operationId ??
      device.receipt?.operationId;
    return {
      ...context,
      scope: "device" as const,
      device,
      siblings,
      pollHealth,
      suggestedCommands: [command(focusedPeer?.environmentId, operationId)],
    };
  }
  return {
    ...context,
    scope: "overview" as const,
    headline: text(input.headline),
    verdict: text(input.verdict),
    detail: optionalText(input.detail),
    pollHealth,
    laptop: laptopDiagnostic,
    devices: peers,
    suggestedCommands: [command()],
  };
}

export type InstallStatusDiagnosticReport = ReturnType<typeof buildInstallStatusDiagnosticReport>;

export function formatInstallStatusDiagnosticReport(report: InstallStatusDiagnosticReport): string {
  const status = report.scope === "overview" ? report : report.device;
  const shown = report.scope === "overview" ? [report.laptop, ...report.devices] : [report.device];
  const errors = shown.flatMap((device) => [
    device.progress?.error?.message,
    ...(device.stageTimeline?.stages.flatMap(({ error }) => error?.message ?? []) ?? []),
    "selectedAttempt" in device ? device.selectedAttempt?.receipt?.message : undefined,
  ]);
  const plan = report.plan;
  return [
    "# Jones Code Install Status",
    "",
    `Scope: ${report.scope === "overview" ? "Overview" : report.device.label} (${report.viewKind})`,
    `Plan: ${plan?.planId ?? "unavailable"} · Target: ${plan?.target?.version ?? "unavailable"} (${plan?.target?.sourceSha ?? "unavailable"})`,
    `Status: ${status.headline} (${status.verdict})${status.detail ? ` · ${status.detail}` : ""}`,
    ...[...new Set(errors.filter(Boolean))].map((message) => `Error: ${message}`),
    ...report.suggestedCommands.map((hint) => `Inspect: \`${hint}\``),
    "",
    "```json",
    JSON.stringify(report, null, 2).replaceAll("`", "\\u0060"),
    "```",
  ].join("\n");
}
