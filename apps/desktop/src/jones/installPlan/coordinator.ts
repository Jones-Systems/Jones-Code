// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Native coordinator supplies clocks and validates captured worker exit evidence.
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as NodeCrypto from "node:crypto";
import { canonicalJonesCommand } from "@t3tools/client-runtime/jones/updates/action-journal";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  JonesInstallPlanRequest as RequestSchema,
  JonesInstallPlanTarget,
  JONES_INSTALL_PLAN_COMMAND_LIMIT,
  ordinaryJonesLaptopProof as ordinaryProof,
  verifiedRunningLaptop,
  type JonesInstallPlanRequest,
  type JonesInstallPlanResult,
  type JonesInstallPlanState,
  type JonesInstallPlan,
  type JonesInstallPlanDevice,
  type JonesInstallPlanLaptopEvidence,
  type JonesInstallPlanLaptopOperation,
  type JonesInstallPlanHostOperation,
  type JonesInstallPlanGrant,
  type JonesInstallPlanReview,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationAdmission } from "@t3tools/contracts/jones/jonesOperations";
import {
  startPlan,
  applyEdit,
  canSupersede,
  isPlanComplete,
  validateReceipt,
  validateOperationEvidence,
  validateDirectiveEvidence,
  validateDirectiveFenceEvidence,
  hasUnconfirmedLauncherOutcome,
  canFenceExpiredOperation,
  isProvisionalUnsupportedReceipt,
  deviceHasPriorInstallForLatestDownload,
  deviceHasRecoveryDuty,
  planHasLaptopRecoveryDuty,
  deviceActiveOperations,
  deviceStagedReceipt,
  canRecordRunningTarget,
  operationOutstanding,
} from "@t3tools/client-runtime/jones/install-plan/model";
import {
  isPlanManagedDisposition,
  reconcileVerifiedManualInstall,
} from "@t3tools/shared/jones/installPlanCloseout";
import { RecoveryPreflightRefused } from "../updates/recoveryPreflight.ts";
import type { JonesDesktopUpdateController } from "../updates/JonesDesktopUpdates.ts";
import {
  PlanStorageError,
  MAX_PLAN_DISPOSITIONS,
  closedPlans,
  retainedPlans,
  type InstallPlanStore,
  type PlanSnapshot,
  type PlanDocument,
  type PlanDispositions,
} from "./store.ts";
import {
  admitPlanWork,
  archiveCurrent,
  commitRevision,
  documentRevision,
  heldByClosedPlan,
  matchesOrphanReceipt,
  orphanedPlanCommands,
  receiptDetailsFit,
  recoveryHistory,
  replaceRetainedPlan,
  unpersistedVerifiedUnsupportedReceipt,
} from "./journal.ts";

export interface LaptopInstallBinding {
  readonly operationId: string;
  readonly stagedHandle: string;
  readonly targetSource: string;
  readonly targetTree: string;
  readonly transactionId: string;
  readonly fromGeneration: string;
}
export interface LaptopNativeOutcome {
  readonly transactionId: string;
  readonly status: "committed" | "rolled-back";
  readonly activeGeneration: string;
  readonly activeSource: string;
  readonly activeTree: string;
}
export type LaptopStartupPreimage = NonNullable<JonesInstallPlanLaptopOperation["prebinding"]> & {
  readonly environmentId: EnvironmentId;
  readonly currentVersion: string;
  readonly targetSource: string;
  readonly targetTree: string;
};
const localPending = (operation: JonesInstallPlanLaptopOperation) =>
  operation.result === undefined ||
  operation.result.code === "native-unconfirmed" ||
  ["running", "stop-requested", "held"].includes(operation.result.status);
const outstanding = operationOutstanding;
const preservesHeldReason = (
  previous: JonesInstallPlanHostOperation["receipt"],
  next: NonNullable<JonesInstallPlanHostOperation["receipt"]>,
) =>
  previous === undefined ||
  previous.phase !== next.phase ||
  ((!hasUnconfirmedLauncherOutcome(previous) || hasUnconfirmedLauncherOutcome(next)) &&
    (previous.code !== "cleanup-unconfirmed" || next.code === previous.code));
const same = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return false;
  const keys = Object.keys(left).sort();
  return (
    sameKeys(keys, Object.keys(right).sort()) &&
    keys.every((key) =>
      same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
};
const sameKeys = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const MAX_OPERATIONS = 16;
const LEASE_MS = 120_000;
const PAUSED_GATE_MESSAGE =
  "Laptop verification is temporarily unavailable. Check the Laptop before continuing.";
const AUTO_INSTALL_HOLD = "Automatic install paused. Review the Laptop and install manually.";
const AUTO_INSTALL_SPACE_HOLD =
  "Automatic install paused. The Laptop doesn't have enough free space for a full backup copy, and a clone backup isn't available. Free up space, then install manually.";
function withoutLaptopOptions({
  autoInstall: _auto,
  autoInstallHold: _hold,
  extendedMigration: _migration,
  migrationSeconds: _seconds,
  migrationGeneration: _generation,
  ...laptop
}: JonesInstallPlan["laptop"]) {
  return laptop;
}
type MigrationOptions = Pick<JonesInstallPlan["laptop"], "extendedMigration" | "migrationSeconds">;

function migrationOptions(
  requested: MigrationOptions | undefined,
  fallback: MigrationOptions = {},
): MigrationOptions {
  if (requested?.migrationSeconds !== undefined)
    return { migrationSeconds: requested.migrationSeconds };
  if (requested?.extendedMigration !== undefined)
    return requested.extendedMigration ? { extendedMigration: true } : {};
  if (fallback.migrationSeconds !== undefined)
    return { migrationSeconds: fallback.migrationSeconds };
  return fallback.extendedMigration ? { extendedMigration: true } : {};
}

function withMigration(
  {
    extendedMigration: _legacy,
    migrationSeconds: _seconds,
    migrationGeneration: _generation,
    ...laptop
  }: JonesInstallPlan["laptop"],
  choice: MigrationOptions,
  generation?: string,
) {
  return {
    ...laptop,
    ...choice,
    ...(choice.migrationSeconds !== undefined && generation !== undefined
      ? { migrationGeneration: generation }
      : {}),
  };
}

function withoutPendingMigration({
  pendingMigration: _pending,
  ...document
}: PlanDocument): PlanDocument {
  return document;
}

const isTarget = Schema.is(JonesInstallPlanTarget);
const sameCandidate = (
  target: JonesInstallPlanTarget,
  candidate: JonesInstallPlanTarget | undefined,
) =>
  candidate !== undefined &&
  target.laptopArtifactId !== undefined &&
  target.laptopArtifactId === candidate.laptopArtifactId &&
  target.repository === candidate.repository &&
  target.version === candidate.version &&
  target.sourceSha === candidate.sourceSha &&
  target.sourceTree === candidate.sourceTree;

function holdAutoInstall(plan: JonesInstallPlan, reason = AUTO_INSTALL_HOLD): JonesInstallPlan {
  const { autoInstall: _auto, ...laptop } = plan.laptop;
  return {
    ...plan,
    revision: plan.revision + 1,
    laptop: { ...laptop, autoInstallHold: reason },
  };
}
const DEVICE_RECOVERY_HOLD = "An earlier plan still needs recovery on this device.";
const PUBLICATION_WITHHELD_MESSAGE =
  "Follower publication requires an unmanaged, natively verified active build.";

const verificationBlocked = (evidence: JonesInstallPlanLaptopEvidence) =>
  evidence.activationBlocked || evidence.reopenToCheckInstall === true;

function matchesLaptopBuild(
  plan: JonesInstallPlan,
  native: JonesDesktopUpdateController["state"]["jones"],
) {
  const { target } = plan;
  return (
    target.laptopArtifactId !== undefined &&
    native?.environmentId === plan.laptop.environmentId &&
    native.provenance?.artifactId === target.laptopArtifactId &&
    native.provenance.version === target.version &&
    native.provenance.sourceSha === target.sourceSha &&
    native.provenance.sourceTree === target.sourceTree
  );
}

type RolloutGate = NonNullable<JonesInstallPlan["laptop"]["gate"]>;
function rolloutGateStatus(
  environmentId: EnvironmentId,
  gate: RolloutGate,
  evidence: JonesInstallPlanLaptopEvidence,
): "verified" | "paused" | "changed" {
  const identityKeys = ["activeGeneration", "activeSource", "activeTree"] as const;
  const ordinary = gate.verificationKind === "ordinary-recovery";
  const recorded = gate.ordinaryRecovery;
  if (
    (ordinary
      ? recorded === undefined ||
        recorded.transactionId !== gate.transactionId ||
        recorded.activeGeneration !== gate.activeGeneration
      : recorded !== undefined) ||
    (evidence.environmentId !== undefined && evidence.environmentId !== environmentId) ||
    identityKeys.some((key) => evidence[key] !== undefined && evidence[key] !== gate[key]) ||
    (evidence.committedTransactionId !== undefined &&
      (ordinary || evidence.committedTransactionId !== gate.transactionId)) ||
    (evidence.ordinaryRecovery !== undefined &&
      (!ordinary || !same(recorded, evidence.ordinaryRecovery)))
  )
    return "changed";

  const proofAvailable = ordinary
    ? ordinaryProof(evidence) !== undefined
    : evidence.committedTransactionId !== undefined;
  return !verificationBlocked(evidence) &&
    proofAvailable &&
    evidence.environmentId === environmentId &&
    identityKeys.every((key) => evidence[key] === gate[key])
    ? "verified"
    : "paused";
}

function manualCloseReview(
  plan: JonesInstallPlan,
  evidence: JonesInstallPlanLaptopEvidence,
): JonesInstallPlanState["view"]["manualClose"] {
  // Closing records the bound running build. The publication path separately requires rollout proof.
  const { activeSource, activeTree, activeVersion, activeGeneration } = evidence;
  if (
    evidence.environmentId !== plan.laptop.environmentId ||
    verificationBlocked(evidence) ||
    activeGeneration === undefined ||
    activeSource === undefined ||
    activeTree === undefined ||
    activeVersion === undefined ||
    activeVersion.length > 128
  )
    return undefined;

  const closedGate = plan.laptop.gateClosed;
  const differentBuild =
    activeSource !== plan.target.sourceSha || activeTree !== plan.target.sourceTree;
  const changedFromStart =
    activeVersion !== plan.from.version ||
    (plan.from.sourceSha !== undefined && activeSource !== plan.from.sourceSha);
  if (
    closedGate?.reason !== "changed" &&
    !(
      (plan.laptop.gate === undefined || closedGate !== undefined) &&
      differentBuild &&
      changedFromStart
    )
  )
    return undefined;

  return {
    activeGeneration,
    laptop: { version: activeVersion, sourceSha: activeSource, sourceTree: activeTree },
  };
}

const commandBody = (request: JonesInstallPlanRequest) =>
  NodeCrypto.createHash("sha256").update(canonicalJonesCommand(request)).digest("hex");

function matchesOperationTarget(
  plan: JonesInstallPlan,
  device: JonesInstallPlanDevice,
  operation: JonesInstallPlanHostOperation,
): boolean {
  const request = operation.request;
  if (request.input.environmentId !== device.environmentId) return false;
  if (request.kind === "plan-directive") {
    const input = request.input;
    return (
      operation.step === "directive" &&
      input.directiveId === operation.operationId &&
      input.repository === plan.target.repository &&
      input.targetSource === plan.target.sourceSha &&
      input.targetTree === plan.target.sourceTree
    );
  }
  const { action, admission, correlation, operationId } = request.input;
  return (
    operationId === operation.operationId &&
    operation.step !== "directive" &&
    (operation.step === "install") === (action.kind === "install") &&
    (action.kind === "download" ? action.sourceSha : action.targetSource) ===
      plan.target.sourceSha &&
    (admission?.kind !== "follower" ||
      (admission.targetSource === plan.target.sourceSha &&
        admission.targetTree === plan.target.sourceTree)) &&
    correlation?.planId === plan.planId &&
    correlation.deviceKey === device.environmentId
  );
}

function appliedFollowerAdmission(
  plan: JonesInstallPlan,
  device: JonesInstallPlanDevice,
  operation: JonesInstallPlanHostOperation | undefined,
): Extract<JonesOperationAdmission, { kind: "follower" }> | undefined {
  if (
    operation?.request.kind !== "plan-directive" ||
    operation.directive?.kind !== "applied" ||
    !matchesOperationTarget(plan, device, operation)
  )
    return undefined;
  const { enrollmentId, directiveId, targetSource, targetTree } = operation.request.input;
  const { directive } = operation.directive;
  if (
    enrollmentId !== device.enrollmentId ||
    directive.directiveId !== directiveId ||
    directive.targetSource !== targetSource ||
    directive.targetTree !== targetTree ||
    directive.mode !== "manual-review" ||
    !Number.isFinite(Date.parse(directive.issuedAt))
  )
    return undefined;
  return { kind: "follower", enrollmentId, directiveId, targetSource, targetTree };
}

function refreshCommands(document: PlanDocument): PlanDocument {
  if (document.commands === undefined) return document;
  const plans = retainedPlans(document);
  let changed = false;
  const commands = document.commands.map((entry) => {
    const receipt =
      entry.receipt.bodyHash === undefined
        ? { ...entry.receipt, bodyHash: entry.body }
        : entry.receipt;
    if (receipt !== entry.receipt) changed = true;
    const normalized = receipt === entry.receipt ? entry : { ...entry, receipt };
    const wasUnsupported = receipt.outcome === "terminal" && receipt.code === "unsupported";
    if (entry.orphanReceipt !== undefined || (receipt.outcome !== "reserved" && !wasUnsupported))
      return normalized;
    const plan = plans.find((p) => p.planId === receipt.planId);
    if (plan === undefined) {
      if (!wasUnsupported || receipt.requestType !== "claim") return normalized;
      changed = true;
      const { code: _unsupported, ...binding } = receipt;
      return { ...entry, receipt: { ...binding, outcome: "reserved" as const } };
    }
    const { environmentId, action, targetSource, stagedHandle } = receipt.command;
    if (plan.target.sourceSha !== targetSource) return normalized;
    const orphanReceipt = unpersistedVerifiedUnsupportedReceipt(plan, normalized);
    if (orphanReceipt !== undefined) {
      changed = true;
      return {
        ...entry,
        receipt: { ...receipt, outcome: "terminal" as const, code: "unsupported" },
        orphanReceipt,
      };
    }
    const step = action === "install" ? "install" : "download";
    const local =
      plan.laptop.environmentId === environmentId && receipt.requestType !== "claim"
        ? plan.laptop.operations.find(
            (op) => op.operationId === receipt.operationId && op.step === step,
          )
        : undefined;
    const device = plan.devices.find((d) => d.environmentId === environmentId);
    const remote =
      receipt.requestType === "claim" && device !== undefined
        ? device.operations.find(
            (op) =>
              op.operationId === receipt.operationId &&
              op.step === step &&
              matchesOperationTarget(plan, device, op),
          )
        : undefined;
    const remoteReceipt =
      remote !== undefined && remote.review?.stagedHandle === stagedHandle
        ? remote.receipt
        : undefined;
    const settled =
      local !== undefined
        ? !localPending(local) && local.review?.stagedHandle === stagedHandle
        : remote !== undefined && remoteReceipt !== undefined && !outstanding(remote);
    const correctedInFlight =
      wasUnsupported &&
      remoteReceipt !== undefined &&
      !isProvisionalUnsupportedReceipt(remoteReceipt);
    const code = settled ? (local?.result?.code ?? remoteReceipt?.code) : undefined;
    if (
      (!settled && !correctedInFlight) ||
      (wasUnsupported && (remoteReceipt === undefined || code === receipt.code))
    )
      return normalized;
    changed = true;
    const { code: _previousCode, ...binding } = receipt;
    return {
      ...entry,
      receipt: {
        ...binding,
        outcome: settled ? ("terminal" as const) : ("reserved" as const),
        ...(code === undefined ? {} : { code }),
      },
    };
  });
  return changed ? { ...document, commands } : document;
}

/** Only ESRCH for both captured identities proves a stopped transfer after restart. No signals are sent. */
function workerAbsent(worker: { readonly pid: number; readonly processGroup: number }): boolean {
  if (![worker.pid, worker.processGroup].every((pid) => Number.isSafeInteger(pid) && pid > 1))
    return false;
  const absent = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  return absent(-worker.processGroup) && absent(worker.pid);
}

const compiledIs1 = Schema.is(RequestSchema);
const decodeExactRequest = Schema.decodeUnknownOption(RequestSchema, {
  onExcessProperty: "error",
});

type LaptopCopyCandidate = NonNullable<JonesInstallPlanLaptopOperation["expectedCopy"]>;

export interface LaptopCopyRecovery {
  readonly operationId: string;
  readonly environmentId: EnvironmentId;
  readonly target: JonesInstallPlan["target"];
  readonly expected: LaptopCopyCandidate;
}

export function createInstallPlanCoordinator(options: {
  readonly store: InstallPlanStore;
  readonly controller: Pick<
    JonesDesktopUpdateController,
    | "state"
    | "busy"
    | "laptopEvidence"
    | "retiredLaptopInstall"
    | "download"
    | "stopDownload"
    | "discard"
    | "laptopStageSelectionName"
    | "isLaptopStageAbsent"
    | "install"
    | "isStaged"
    | "stagedBuild"
    | "recoveryPreflight"
    | "validateRecoveryReview"
  > &
    Partial<Pick<JonesDesktopUpdateController, "recoverAdmittedCopy" | "verifiedAdmittedCopy">>;
  readonly localEnvironmentId: () => EnvironmentId | undefined;
  readonly track: <A>(work: () => Promise<A>) => Promise<A>;
  readonly broadcast: (state: JonesInstallPlanState) => void;
  readonly now: () => number;
  readonly uuid: () => string;
  readonly workerAbsent?: typeof workerAbsent;
}) {
  const active = new Set<string>();
  let disposed = false;
  let lastState: JonesInstallPlanState | undefined;
  const now = () => new Date(options.now()).toISOString();
  const migrationCandidate = () => {
    const native = options.controller.state.jones;
    const provenance = native?.provenance;
    if (
      native === undefined ||
      provenance === undefined ||
      native.environmentId === undefined ||
      native.environmentId !== options.localEnvironmentId() ||
      !Number.isSafeInteger(provenance.artifactId)
    )
      return undefined;
    const target = {
      repository: provenance.repository,
      version: provenance.version,
      sourceSha: provenance.sourceSha,
      sourceTree: provenance.sourceTree,
      laptopArtifactId: provenance.artifactId,
      ...(provenance.buildStartedAt === undefined
        ? {}
        : { buildStartedAt: provenance.buildStartedAt }),
    };
    return isTarget(target) ? target : undefined;
  };
  const migrationTargetFor = (document: PlanDocument, evidence: JonesInstallPlanLaptopEvidence) => {
    const target = migrationCandidate();
    const current = document.current;
    const phase = options.controller.state.jones?.phase;
    if (
      target === undefined ||
      disposed ||
      verificationBlocked(evidence) ||
      evidence.environmentId !== options.localEnvironmentId() ||
      evidence.activeGeneration === undefined ||
      options.controller.busy === "install" ||
      phase === "preparing" ||
      phase === "installing" ||
      laptopHasOrphan(document) ||
      closedPlans(document).some(planHasLaptopRecoveryDuty) ||
      (current !== null &&
        (current.cancelled ||
          current.dismissedAt !== undefined ||
          current.supersededAt !== undefined ||
          current.hostOnly ||
          current.laptop.environmentId !== evidence.environmentId ||
          current.laptop.gate !== undefined ||
          current.laptop.gateClosed !== undefined ||
          !sameCandidate(current.target, target) ||
          current.laptop.operations.some((op) => op.step === "install" && localPending(op))))
    )
      return undefined;
    return target;
  };
  const stateOf = (
    snapshot: PlanSnapshot,
    evidence: JonesInstallPlanLaptopEvidence,
    document = snapshot.document,
  ): JonesInstallPlanState => {
    const current = document.current;
    const migrationTarget =
      snapshot.readOnly === undefined ? migrationTargetFor(document, evidence) : undefined;
    const pending = document.pendingMigration;
    const editable = snapshot.readOnly === undefined && current !== null;
    const manualClose = editable ? manualCloseReview(current, evidence) : undefined;
    const orphans = snapshot.readOnly === undefined ? orphanedPlanCommands(document) : [];
    return {
      schema: 1,
      current,
      last: document.last,
      clientCommands: 1,
      laptop: evidence,
      ...(snapshot.readOnly === undefined
        ? {
            documentRevision: documentRevision(document),
            recoveryHistory: recoveryHistory(document),
            ...(orphans.length === 0
              ? {}
              : { orphanedCommands: orphans.map(({ receipt }) => receipt) }),
          }
        : {}),
      view: {
        complete: editable && isPlanComplete(current),
        ...(migrationTarget === undefined ? {} : { migrationTarget }),
        ...(current === null &&
        pending !== undefined &&
        pending.environmentId === evidence.environmentId &&
        pending.generation === evidence.activeGeneration &&
        sameCandidate(pending.target, migrationTarget)
          ? { pendingMigration: pending }
          : {}),
        ...(editable ? { cancelPlan: 1 as const, deviceRecovery: 1 as const } : {}),
        ...(snapshot.readOnly === undefined
          ? {
              recoveryHistory: 1 as const,
              directiveFence: 1 as const,
              orphanRecovery: 1 as const,
              boundAdmission: 1 as const,
              matchRunningLaptop: 1 as const,
              autoInstall: 1 as const,
              laptopAutoInstall: 1 as const,
              migrationLimit: 1 as const,
            }
          : {}),
        ...(manualClose === undefined ? {} : { manualClose }),
      },
      ...(snapshot.readOnly === undefined ? {} : { readOnly: snapshot.readOnly }),
    };
  };
  const gate = (
    plan: JonesInstallPlan,
    evidence: JonesInstallPlanLaptopEvidence,
  ): JonesInstallPlan => {
    const { gate: old, gateClosed, gatePause, ...laptop } = plan.laptop;
    const paused = gatePause === true && gateClosed?.reason === "blocked";
    if (gateClosed !== undefined && (!paused || old === undefined)) return plan;
    if (old !== undefined) {
      const status = rolloutGateStatus(plan.laptop.environmentId, old, evidence);
      if ((status === "verified" && !paused) || (status === "paused" && paused)) return plan;
      return {
        ...plan,
        revision: plan.revision + 1,
        laptop: {
          ...laptop,
          gate: old,
          ...(status === "changed"
            ? { gateClosed: { at: now(), reason: "changed" as const } }
            : status === "paused"
              ? { gatePause: true as const, gateClosed: { at: now(), reason: "blocked" as const } }
              : {}),
        },
      };
    }

    const identity = evidence.environmentId === plan.laptop.environmentId;
    const ordinary = ordinaryProof(evidence);
    const transactionId = evidence.committedTransactionId ?? ordinary?.transactionId;
    if (
      !identity ||
      verificationBlocked(evidence) ||
      (evidence.ordinaryRecovery !== undefined && ordinary === undefined) ||
      transactionId === undefined ||
      evidence.activeGeneration === undefined ||
      evidence.activeSource !== plan.target.sourceSha ||
      evidence.activeTree !== plan.target.sourceTree
    )
      return plan;
    return {
      ...plan,
      revision: plan.revision + 1,
      laptop: {
        ...plan.laptop,
        gate: {
          openedAt: now(),
          basis:
            ordinary === undefined && plan.laptop.binding?.transactionId === transactionId
              ? "plan-install"
              : "prior-verified",
          ...(ordinary === undefined
            ? {}
            : {
                verificationKind: "ordinary-recovery" as const,
                ordinaryRecovery: ordinary,
              }),
          transactionId,
          activeGeneration: evidence.activeGeneration,
          activeSource: evidence.activeSource,
          activeTree: evidence.activeTree,
        },
      },
    };
  };
  const prebindingPreimage = (
    plan: JonesInstallPlan,
    operation: JonesInstallPlanLaptopOperation,
  ): LaptopStartupPreimage | undefined => {
    const { prebinding, review } = operation;
    if (
      prebinding === undefined ||
      review === undefined ||
      prebinding.stagedHandle !== review.stagedHandle ||
      prebinding.fromSource !== review.expectedInstalledSource ||
      review.targetSource !== plan.target.sourceSha
    )
      return undefined;
    return {
      ...prebinding,
      environmentId: plan.laptop.environmentId,
      currentVersion: review.currentVersion,
      targetSource: plan.target.sourceSha,
      targetTree: plan.target.sourceTree,
    };
  };
  const matchesPrebinding = (
    plan: JonesInstallPlan,
    operation: JonesInstallPlanLaptopOperation,
    evidence: JonesInstallPlanLaptopEvidence,
  ): boolean => {
    const preimage = prebindingPreimage(plan, operation);
    return (
      preimage !== undefined &&
      evidence.environmentId === preimage.environmentId &&
      evidence.activeGeneration === preimage.fromGeneration &&
      evidence.activeSource === preimage.fromSource &&
      evidence.activeTree === preimage.fromTree &&
      !verificationBlocked(evidence) &&
      options.controller.isStaged({
        targetSource: preimage.targetSource,
        targetTree: preimage.targetTree,
        stagedHandle: preimage.stagedHandle,
        currentVersion: preimage.currentVersion,
        expectedInstalledSource: preimage.fromSource,
      })
    );
  };
  const startupRecoveryFor = (snapshot: PlanSnapshot) => {
    if (
      disposed ||
      snapshot.readOnly !== undefined ||
      active.size > 0 ||
      options.controller.busy !== null
    )
      return undefined;
    const [candidate, other] = retainedPlans(snapshot.document).flatMap((plan) =>
      plan.laptop.operations.filter(localPending).map((operation) => ({ plan, operation })),
    );
    if (candidate === undefined || other !== undefined) return undefined;
    const { plan, operation } = candidate;
    const { binding, stageAbandonment } = plan.laptop;
    if (
      operation.step !== "install" ||
      operation.worker !== undefined ||
      (stageAbandonment !== undefined && stageAbandonment.status !== "retired")
    )
      return undefined;
    if (binding !== undefined) {
      const previous = plan.laptop.operations.find(
        (entry) => entry.operationId === binding.operationId,
      );
      if (previous?.step !== "install" || previous === operation || localPending(previous))
        return undefined;
    }
    const preimage = prebindingPreimage(plan, operation);
    return preimage === undefined ? undefined : { operation, preimage };
  };
  const reconcileLaptopInstall = async (
    plan: JonesInstallPlan,
    operation: JonesInstallPlanLaptopOperation,
    evidence: JonesInstallPlanLaptopEvidence,
    inspected: JonesInstallPlanLaptopOperation | undefined,
  ): Promise<NonNullable<JonesInstallPlanLaptopOperation["result"]>> => {
    const { binding } = plan.laptop;
    if (operation.prebinding !== undefined) {
      // An unconsumed reservation proves only that the plan fence was never crossed.
      // Native startup must also rule out preparation and confirm the original stage and preimage.
      const interrupted =
        inspected === operation &&
        active.size === 0 &&
        options.controller.busy === null &&
        evidence.startupInspectionComplete === true &&
        matchesPrebinding(plan, operation, evidence);
      return interrupted
        ? { status: "interrupted", code: "install-not-dispatched", at: now() }
        : { status: "held", code: "native-unconfirmed", at: now() };
    }

    const nativeReady =
      options.controller.busy === null &&
      !verificationBlocked(evidence) &&
      evidence.environmentId === plan.laptop.environmentId &&
      evidence.activeGeneration !== undefined;
    const committedGeneration =
      nativeReady && evidence.committedTransactionId === evidence.activeGeneration;
    const manualGeneration = nativeReady && ordinaryProof(evidence) !== undefined;
    const targetVerified =
      (committedGeneration || manualGeneration) &&
      evidence.activeSource === plan.target.sourceSha &&
      evidence.activeTree === plan.target.sourceTree;
    const bound = binding?.operationId === operation.operationId;
    const committed =
      targetVerified &&
      committedGeneration &&
      bound &&
      evidence.activeGeneration === binding.transactionId &&
      evidence.activeGeneration !== binding.fromGeneration;
    if (committed) return { status: "committed", at: now() };
    if (operation.result?.code === "native-binding-changed") return operation.result;

    // A separately verified build settles the active target without crediting this attempt.
    const external =
      (targetVerified &&
        (manualGeneration || !bound || evidence.activeGeneration !== binding.transactionId)) ||
      (manualGeneration &&
        bound &&
        evidence.activeGeneration !== binding.fromGeneration &&
        evidence.activeGeneration !== binding.transactionId);
    const retired =
      !external && nativeReady && bound && (await options.controller.retiredLaptopInstall(binding));
    return external || retired
      ? {
          status: "interrupted",
          code: external && targetVerified ? "target-verified-elsewhere" : "install-not-active",
          at: now(),
        }
      : { status: "held", code: "native-unconfirmed", at: now() };
  };
  const reconcile = async (
    plan: JonesInstallPlan,
    evidence: JonesInstallPlanLaptopEvidence,
    inspected: JonesInstallPlanLaptopOperation | undefined,
  ): Promise<JonesInstallPlan> => {
    const abandonment = plan.laptop.stageAbandonment;
    const retired =
      abandonment !== undefined &&
      abandonment.status !== "retired" &&
      abandonment.selectionName !== undefined &&
      !active.has(abandonment.operationId) &&
      evidence.environmentId === plan.laptop.environmentId &&
      (await options.controller
        .isLaptopStageAbsent(abandonment.selectionName, abandonment.handle)
        .catch(() => false));
    if (retired) plan = withStageAbandonmentResult(plan, abandonment.operationId, true);
    let changed = false;
    const operations = await Promise.all(
      plan.laptop.operations.map(async (operation): Promise<JonesInstallPlanLaptopOperation> => {
        if (
          active.has(operation.operationId) ||
          (operation.of !== undefined && active.has(operation.of)) ||
          !localPending(operation)
        )
          return operation;
        if (operation.step === "install") {
          const result = await reconcileLaptopInstall(plan, operation, evidence, inspected);
          if (operation.result?.status === result.status && operation.result.code === result.code)
            return operation;
          changed = true;
          return { ...operation, result };
        }
        const staged =
          evidence.environmentId === plan.laptop.environmentId &&
          options.controller.isStaged({
            targetSource: plan.target.sourceSha,
            targetTree: plan.target.sourceTree,
          });
        let status: NonNullable<JonesInstallPlanLaptopOperation["result"]>["status"] = "held";
        const original =
          operation.of === undefined
            ? operation
            : (plan.laptop.operations.find((entry) => entry.operationId === operation.of) ??
              operation);
        const worker = operation.worker ?? original.worker;
        const copyAdmitted = [operation.result?.code, original.result?.code].some(
          (code) => code === "copy-admitted" || code === "copy-unconfirmed",
        );
        let code = copyAdmitted ? "copy-unconfirmed" : "preparation-unconfirmed";
        const confirmed = copyAdmitted
          ? staged &&
            original.expectedCopy !== undefined &&
            original.expectedCopy.handle === options.controller.stagedBuild?.handle &&
            options.controller.verifiedAdmittedCopy?.(original.operationId) === true
          : staged;
        if (confirmed && (operation.step === "download" || operation.step === "stop")) {
          status = "completed";
          code = "stage-confirmed";
        } else if (
          !copyAdmitted &&
          worker !== undefined &&
          (options.workerAbsent ?? workerAbsent)(worker)
        ) {
          status =
            operation.step === "stop" ||
            plan.laptop.operations.some((o) => o.of === operation.operationId)
              ? "stopped"
              : "interrupted";
          code = "worker-exited";
        }
        if (operation.result?.status === status && operation.result.code === code) return operation;
        changed = true;
        return {
          ...operation,
          ...(worker === undefined ? {} : { worker }),
          ...(confirmed &&
          copyAdmitted &&
          operation.step === "download" &&
          original.expectedCopy !== undefined
            ? { createdStagedHandle: original.expectedCopy.handle }
            : {}),
          result: { status, code, at: now() },
        };
      }),
    );
    return changed
      ? { ...plan, revision: plan.revision + 1, laptop: { ...plan.laptop, operations } }
      : plan;
  };
  const announce = (state: JonesInstallPlanState) => {
    if (disposed) return;
    lastState = state;
    options.broadcast(state);
  };
  const markLaptopStopped = (
    dispositions: PlanDispositions,
    plan: JonesInstallPlan,
  ): PlanDispositions => {
    const matching = (target: PlanDispositions["targets"][number]) =>
      target.targetSource === plan.target.sourceSha &&
      target.targetTree === plan.target.sourceTree &&
      target.laptopStopped !== true;
    return dispositions.targets.some(matching)
      ? {
          ...dispositions,
          targets: dispositions.targets.map((target) =>
            matching(target) ? { ...target, laptopStopped: true } : target,
          ),
        }
      : dispositions;
  };
  const reconcileJournal = async (
    snapshot: PlanSnapshot,
    evidence: JonesInstallPlanLaptopEvidence,
    inspected: JonesInstallPlanLaptopOperation | undefined,
  ) => {
    let { document, dispositions } = snapshot;
    if (snapshot.readOnly !== undefined) return { document, dispositions };
    const pending = document.pendingMigration;
    // During startup provenance may still be loading. Only a known replacement invalidates the choice.
    const candidate = migrationCandidate();
    if (
      pending !== undefined &&
      (document.current !== null ||
        (evidence.environmentId !== undefined &&
          pending.environmentId !== evidence.environmentId) ||
        (evidence.activeGeneration !== undefined &&
          pending.generation !== evidence.activeGeneration) ||
        (candidate !== undefined && !sameCandidate(pending.target, candidate)))
    )
      document = withoutPendingMigration(document);
    for (const plan of retainedPlans(document)) {
      const current = plan === document.current;
      if (!current && !planHasLaptopRecoveryDuty(plan)) continue;
      let next = await reconcile(plan, evidence, inspected);
      if (current) {
        // Reinstalling the same source can change the outgoing generation while
        // preserving an open plan. Its previous time budget cannot follow it.
        if (
          next.laptop.migrationSeconds !== undefined &&
          ((evidence.activeGeneration !== undefined &&
            next.laptop.migrationGeneration !== evidence.activeGeneration) ||
            (candidate !== undefined && !sameCandidate(next.target, candidate)))
        ) {
          next = { ...next, revision: next.revision + 1, laptop: withMigration(next.laptop, {}) };
          if (next.laptop.autoInstall) next = holdAutoInstall(next);
        }
        // A persisted preference cannot recreate the completing download callback after restart.
        const latest = next.laptop.operations.at(-1);
        if (
          next.laptop.autoInstall === true &&
          latest?.step === "download" &&
          (localPending(latest) ||
            latest.result?.status === "completed" ||
            latest.result?.status === "interrupted") &&
          !active.has(latest.operationId)
        )
          next = holdAutoInstall(next);
        next = gate(next, evidence);
        if (
          next.laptop.operations.some(
            (operation) =>
              operation.result?.status === "held" || operation.result?.status === "interrupted",
          )
        )
          dispositions = markLaptopStopped(dispositions, next);
      }
      if (next !== plan) document = replaceRetainedPlan(document, next);
    }
    // A verified manual install (manifest, launched receipt, ready backend) newer than an open
    // plan's target supersedes it. The archived plan keeps its history and obligations, and the
    // loop above still reconciles it while it has a Laptop recovery duty.
    const manual = ordinaryProof(evidence);
    if (
      manual !== undefined &&
      active.size === 0 &&
      options.controller.busy === null &&
      !verificationBlocked(evidence) &&
      evidence.environmentId !== undefined &&
      evidence.activeVersion !== undefined &&
      evidence.activeSource !== undefined &&
      evidence.activeTree !== undefined &&
      document.current !== null
    ) {
      const reconciled = reconcileVerifiedManualInstall(
        { document, dispositions },
        {
          environmentId: evidence.environmentId,
          version: evidence.activeVersion,
          sourceSha: evidence.activeSource,
          sourceTree: evidence.activeTree,
          generation: manual.activeGeneration,
        },
        { now: now(), planId: options.uuid },
      );
      if (reconciled.decision.kind === "supersede") {
        document = reconciled.document;
        dispositions = reconciled.dispositions;
      }
    }
    return { document: refreshCommands(document), dispositions };
  };
  const transact = async <T>(
    work: (
      snapshot: PlanSnapshot,
      evidence: JonesInstallPlanLaptopEvidence,
    ) => Promise<{
      document: PlanDocument;
      dispositions: PlanDispositions;
      result: T;
    }>,
  ): Promise<T> =>
    options.store.transact(async (snapshot) => {
      const evidence = await options.controller.laptopEvidence();
      return work(snapshot, evidence);
    });
  const nativeChange = async (
    matches: (plan: JonesInstallPlan) => boolean,
    change: (
      plan: JonesInstallPlan,
      evidence: JonesInstallPlanLaptopEvidence,
      archived: boolean,
    ) => JonesInstallPlan,
    selection: {
      readonly required?: boolean;
      readonly currentFallback?: (plan: JonesInstallPlan) => boolean;
    } = {},
  ) => {
    const state = await transact(async (snapshot, evidence) => {
      if (snapshot.readOnly !== undefined) throw new Error("Native plan journal is read-only.");
      const [first, ambiguous] = retainedPlans(snapshot.document).filter(matches);
      const current = snapshot.document.current;
      const plan =
        first ?? (current !== null && selection.currentFallback?.(current) ? current : undefined);
      if (ambiguous !== undefined || (selection.required === true && plan === undefined))
        throw new Error("The native attempt has no unique plan binding.");
      if (plan === undefined) return { ...snapshot, result: stateOf(snapshot, evidence) };
      const next = change(plan, evidence, plan !== snapshot.document.current);
      const document = commitRevision(
        snapshot.document,
        refreshCommands(
          next === plan ? snapshot.document : replaceRetainedPlan(snapshot.document, next),
        ),
      );
      return {
        document,
        dispositions: snapshot.dispositions,
        result: stateOf(snapshot, evidence, document),
      };
    });
    announce(state);
    return state;
  };
  const finishLaptop = async (
    planId: string,
    operationId: string,
    result: NonNullable<JonesInstallPlanLaptopOperation["result"]>,
    worker?: JonesInstallPlanLaptopOperation["worker"],
    createdStagedHandle?: string,
  ) => {
    let finished = false;
    const state = await nativeChange(
      (plan) => plan.planId === planId,
      (plan) => {
        const operation = plan.laptop.operations.find((entry) => entry.operationId === operationId);
        if (
          operation === undefined ||
          !localPending(operation) ||
          (operation.step === "install" && disposed)
        )
          return plan;
        finished = true;
        return {
          ...plan,
          revision: plan.revision + 1,
          laptop: {
            ...plan.laptop,
            ...(operation.step === "download" &&
            result.status !== "completed" &&
            plan.laptop.autoInstall === true
              ? { autoInstall: false, autoInstallHold: AUTO_INSTALL_HOLD }
              : {}),
            operations: plan.laptop.operations.map((entry) =>
              entry !== operation
                ? entry
                : {
                    ...operation,
                    ...(worker === undefined ? {} : { worker }),
                    ...(createdStagedHandle === undefined ? {} : { createdStagedHandle }),
                    result,
                  },
            ),
          },
        };
      },
    );
    return finished ? state : undefined;
  };
  type AutoDownload = {
    planId: string;
    operationId: string;
    stagedHandle: string;
    from: JonesInstallPlanLaptopEvidence;
    target: JonesInstallPlan["target"];
  };
  type LaptopEffect = {
    planId: string;
    operationId: string;
    action: "download" | "stop" | "install" | "abandon-stage";
    target: JonesInstallPlan["target"];
    review?: JonesInstallPlanReview;
    of?: string;
    artifactId?: number;
    stagedHandle?: string;
    from?: JonesInstallPlanLaptopEvidence;
    automatic?: AutoDownload;
    extendedMigration?: boolean;
    migrationSeconds?: number;
  };
  const withStageAbandonmentResult = (
    plan: JonesInstallPlan,
    operationId: string,
    retired: boolean,
  ): JonesInstallPlan => {
    const stage = plan.laptop.stageAbandonment;
    if (stage?.operationId !== operationId || stage.status === "retired") return plan;
    return {
      ...plan,
      revision: plan.revision + 1,
      laptop: {
        ...plan.laptop,
        stageAbandonment: { ...stage, status: retired ? "retired" : "unconfirmed" },
        operations: retired
          ? plan.laptop.operations.map((operation) =>
              operation.operationId === stage.operationId
                ? {
                    ...operation,
                    result: { status: "stopped", at: now(), code: "stage-retired" },
                  }
                : operation,
            )
          : plan.laptop.operations,
      },
    };
  };
  const recordStageAbandonment = async (effect: LaptopEffect, retired: boolean) => {
    await nativeChange(
      (plan) => plan.planId === effect.planId,
      (plan) => withStageAbandonmentResult(plan, effect.operationId, retired),
    );
  };
  const trackLaptop = <A>(work: () => Promise<A>) =>
    options.track(() => (disposed ? Promise.resolve(undefined) : work()));
  // Only the native completion callback holds this download's original generation and artifact.
  // Recheck the committed reservation inside the tracked dispatch, which can run much later.
  const automaticBinding = (
    proof: AutoDownload,
    plan: JonesInstallPlan | null,
    evidence: JonesInstallPlanLaptopEvidence,
    install?: LaptopEffect,
  ) => {
    if (
      disposed ||
      plan?.planId !== proof.planId ||
      plan.cancelled === true ||
      plan.dismissedAt !== undefined ||
      plan.supersededAt !== undefined ||
      plan.hostOnly === true ||
      plan.laptop.gate !== undefined ||
      plan.laptop.gateClosed !== undefined ||
      plan.laptop.gatePause === true ||
      !same(plan.target, proof.target)
    )
      return undefined;
    const { operations, environmentId, stageAbandonment } = plan.laptop;
    const latest = operations.at(-1);
    const download = install === undefined ? latest : operations.at(-2);
    const { from, stagedHandle, target } = proof;
    if (install === undefined) {
      if (plan.laptop.autoInstall !== true || !active.has(proof.operationId)) return undefined;
    } else if (
      latest?.step !== "install" ||
      latest.operationId !== install.operationId ||
      latest.result?.status !== "running" ||
      latest.extendedMigration !== install.extendedMigration ||
      latest.migrationSeconds !== install.migrationSeconds ||
      !same(latest.review, install.review) ||
      !matchesPrebinding(plan, latest, evidence)
    )
      return undefined;
    if (
      download?.step !== "download" ||
      download.operationId !== proof.operationId ||
      download.result?.status !== "completed" ||
      download.createdStagedHandle !== stagedHandle ||
      (stageAbandonment !== undefined && stageAbandonment.status !== "retired")
    )
      return undefined;
    const { currentVersion, jones: native } = options.controller.state;
    const staged = options.controller.stagedBuild;
    if (
      options.localEnvironmentId() !== environmentId ||
      from.environmentId !== environmentId ||
      evidence.environmentId !== environmentId ||
      from.activeGeneration === undefined ||
      evidence.activeGeneration !== from.activeGeneration ||
      evidence.activeVersion !== currentVersion ||
      from.activeVersion !== currentVersion ||
      evidence.activeSource === undefined ||
      evidence.activeSource !== from.activeSource ||
      evidence.activeTree === undefined ||
      evidence.activeTree !== from.activeTree ||
      verificationBlocked(from) ||
      verificationBlocked(evidence) ||
      options.controller.busy !== null ||
      !matchesLaptopBuild(plan, native) ||
      native?.phase !== "staged" ||
      native.capability.recoveryPolicy !== 1 ||
      !native.capability.install ||
      native.installedSource?.sha !== evidence.activeSource ||
      native.installedSource.tree !== evidence.activeTree ||
      native.stagedHandle !== stagedHandle ||
      staged?.handle !== stagedHandle ||
      staged.version !== target.version ||
      staged.source !== target.sourceSha ||
      !options.controller.isStaged({
        stagedHandle,
        targetSource: target.sourceSha,
        targetTree: target.sourceTree,
        currentVersion,
        expectedInstalledSource: evidence.activeSource,
      })
    )
      return undefined;
    return {
      environmentId,
      stagedHandle,
      currentVersion,
      expectedInstalledSource: evidence.activeSource,
    };
  };
  const reviewDownload = async (
    effect: LaptopEffect,
    state: JonesInstallPlanState,
    stagedHandle: string | undefined,
  ) => {
    if (stagedHandle === undefined || effect.from === undefined) return undefined;
    const proof: AutoDownload = {
      planId: effect.planId,
      operationId: effect.operationId,
      target: effect.target,
      from: effect.from,
      stagedHandle,
    };
    const binding = automaticBinding(proof, state.current, state.laptop);
    if (binding === undefined) return undefined;
    // Keep the store unlocked during inspection so opt-out and cancellation can win.
    const started = options.now();
    const preflight = await options.controller.recoveryPreflight(binding);
    const time = options.now();
    const measured = Date.parse(preflight.measuredAt);
    if (
      disposed ||
      preflight.firstInstall !== false ||
      !same(preflight.binding, binding) ||
      !(started <= measured && measured <= time && time < Date.parse(preflight.expiresAt))
    )
      return undefined;
    // Same choice the manual review offers. A required clone never falls back to a copy.
    const policy = preflight.policies.cloneOrCopy.admissible
      ? ("clone-or-copy" as const)
      : preflight.clone.status === "proved" && preflight.policies.cloneRequired.admissible
        ? ("clone-required" as const)
        : undefined;
    if (policy === undefined) return { hold: AUTO_INSTALL_SPACE_HOLD };
    const review: JonesInstallPlanReview = {
      stagedHandle,
      targetSource: effect.target.sourceSha,
      expectedInstalledSource: binding.expectedInstalledSource,
      currentVersion: binding.currentVersion,
      reviewedAt: now(),
      recovery: { policy, preflightId: preflight.preflightId },
    };
    return { proof, review };
  };
  const installAfterDownload = async (
    effect: LaptopEffect,
    state: JonesInstallPlanState,
    stagedHandle: string | undefined,
  ) => {
    const plan = state.current;
    if (
      disposed ||
      plan?.planId !== effect.planId ||
      plan.laptop.autoInstall !== true ||
      plan.laptop.operations.at(-1)?.operationId !== effect.operationId
    )
      return;
    // Keep native diagnostics and filesystem details out of the shared plan.
    const reviewed = await reviewDownload(effect, state, stagedHandle).catch(() => undefined);
    if (reviewed?.review !== undefined && !disposed) {
      const result = await handleRequest(
        { type: "laptop", action: "install", planId: plan.planId, review: reviewed.review },
        reviewed.proof,
      );
      if (result.refused === undefined) return;
    }
    if (!disposed)
      await nativeChange(
        (current) => current.planId === effect.planId,
        (current, _evidence, archived) =>
          !archived &&
          current.laptop.autoInstall === true &&
          current.laptop.operations.at(-1)?.operationId === effect.operationId
            ? holdAutoInstall(current, reviewed?.hold)
            : current,
      );
  };
  const runLaptop = async (effect: LaptopEffect) => {
    try {
      if (disposed) return;
      if (effect.action === "abandon-stage") {
        const result = await trackLaptop(() => options.controller.discard(effect.stagedHandle!));
        if (result === undefined) return;
        await recordStageAbandonment(effect, result.completed);
      } else if (effect.action === "download") {
        const result = await trackLaptop(() =>
          options.controller.download(
            { artifactId: effect.artifactId!, sourceSha: effect.target.sourceSha },
            { operationId: effect.operationId },
          ),
        );
        if (result === undefined) return;
        const finished = await finishLaptop(
          effect.planId,
          effect.operationId,
          {
            status: result.held
              ? "held"
              : result.stopped
                ? "stopped"
                : result.completed
                  ? "completed"
                  : result.accepted
                    ? "failed"
                    : "refused",
            at: now(),
            ...(result.held ? { code: result.heldCode ?? "exit-unproved" } : {}),
            ...(result.failureMessage === undefined ? {} : { message: result.failureMessage }),
          },
          result.held,
          result.createdStagedHandle,
        );
        if (
          finished !== undefined &&
          result.accepted &&
          result.completed &&
          !result.held &&
          !result.stopped
        )
          await installAfterDownload(effect, finished, result.createdStagedHandle);
      } else if (effect.action === "stop") {
        const result = await options.controller.stopDownload({
          ...(effect.of === undefined ? {} : { operationId: effect.of }),
          sourceSha: effect.target.sourceSha,
        });
        const state = options.controller.state.jones;
        const status =
          result === "stopped"
            ? "stopped"
            : result === "completed" || result === "not-stoppable-phase"
              ? "completed"
              : result === "exit-unproved"
                ? "held"
                : "refused";
        // The download's promise records its own terminal result. An admission refusal cannot end it.
        await finishLaptop(effect.planId, effect.operationId, { status, code: result, at: now() });
        if (result === "exit-unproved" && effect.of !== undefined && state?.phase === "blocked")
          await finishLaptop(effect.planId, effect.of, {
            status: "held",
            code: "exit-unproved",
            at: now(),
          });
      } else {
        const result = await trackLaptop(
          async (): ReturnType<JonesDesktopUpdateController["install"]> => {
            if (effect.automatic !== undefined) {
              const { document, evidence, readOnly } = await transact(
                async (snapshot, evidence) => ({
                  ...snapshot,
                  result: { ...snapshot, evidence },
                }),
              );
              if (
                readOnly !== undefined ||
                hasLaptopHold(document, effect.operationId) ||
                !automaticBinding(effect.automatic, document.current, evidence, effect) ||
                Date.parse(effect.review!.reviewedAt) > options.now() ||
                options.now() - Date.parse(effect.review!.reviewedAt) > LEASE_MS
              )
                return { accepted: false, completed: false, failed: false };
            }
            if (
              effect.migrationSeconds !== undefined &&
              !sameCandidate(effect.target, migrationCandidate())
            )
              return { accepted: false, completed: false, failed: false };
            return options.controller.install(effect.review!.stagedHandle, undefined, {
              operationId: effect.operationId,
              ...(effect.review!.recovery === undefined
                ? {}
                : { recovery: effect.review!.recovery }),
              ...migrationOptions(effect),
            });
          },
        );
        if (result === undefined || disposed) return;
        await nativeChange(
          (plan) => plan.planId === effect.planId,
          (plan, evidence) => {
            if (disposed || result.accepted) return plan;
            const operation = plan.laptop.operations.find(
              (entry) => entry.operationId === effect.operationId,
            );
            if (operation === undefined || !localPending(operation)) return plan;
            const binding = plan.laptop.binding;
            const bound = binding?.operationId === effect.operationId;
            // A refused call alone cannot settle a bound handoff with unknown native effects.
            const failedBeforeActivation =
              result.failed &&
              options.controller.busy === null &&
              !verificationBlocked(evidence) &&
              evidence.environmentId === plan.laptop.environmentId &&
              (!bound || evidence.activeGeneration === binding.fromGeneration);
            const status = failedBeforeActivation ? "failed" : bound ? "held" : "refused";
            return {
              ...plan,
              revision: plan.revision + 1,
              laptop: {
                ...plan.laptop,
                ...(effect.automatic === undefined ? {} : { autoInstallHold: AUTO_INSTALL_HOLD }),
                operations: plan.laptop.operations.map((operation) =>
                  operation.operationId === effect.operationId
                    ? {
                        ...operation,
                        result: {
                          status,
                          code: failedBeforeActivation
                            ? "install-failed"
                            : bound
                              ? "native-unconfirmed"
                              : (result.refusal ?? "install-refused"),
                          at: now(),
                        },
                      }
                    : operation,
                ),
              },
            };
          },
        );
      }
    } catch {
      if (effect.action === "abandon-stage") {
        await recordStageAbandonment(effect, false).catch(() => undefined);
        return;
      }
      if (effect.action === "install" && disposed) return;
      // A lost native handoff is not proof of a refused effect.
      await finishLaptop(effect.planId, effect.operationId, {
        status: "held",
        code: "native-unconfirmed",
        at: now(),
      }).catch(() => undefined);
    } finally {
      active.delete(effect.operationId);
    }
  };

  const disposedRefusal = {
    code: "unsupported",
    message: "The native install plan coordinator is closing.",
  } as const;
  const ownsLaptopOperation = (operationId: string) => (plan: JonesInstallPlan) =>
    plan.laptop.operations.some((operation) => operation.operationId === operationId);
  const laptopHasOrphan = (document: PlanDocument, environmentId = options.localEnvironmentId()) =>
    orphanedPlanCommands(document).some(
      ({ receipt }) =>
        receipt.command.environmentId === environmentId ||
        (environmentId === undefined && receipt.requestType !== "claim"),
    );
  const hasLaptopHold = (document: PlanDocument, issuedOperationId?: string) =>
    laptopHasOrphan(document) ||
    retainedPlans(document).some((plan) => {
      if (!planHasLaptopRecoveryDuty(plan)) return false;
      const issued =
        issuedOperationId !== undefined && active.has(issuedOperationId)
          ? plan.laptop.operations.find((operation) => operation.operationId === issuedOperationId)
          : undefined;
      if (
        issued === undefined ||
        !localPending(issued) ||
        issued.step === "stop" ||
        issued.result?.status === "held"
      )
        return true;
      const { stageAbandonment, operations } = plan.laptop;
      return (
        (stageAbandonment !== undefined && stageAbandonment.status !== "retired") ||
        operations.some(
          (operation) =>
            operation !== issued && operation.of !== issued.operationId && localPending(operation),
        )
      );
    });
  const handleRequest = async (
    req: JonesInstallPlanRequest,
    automatic?: AutoDownload,
  ): Promise<JonesInstallPlanResult> => {
    let effect: LaptopEffect | undefined;
    try {
      if (req.type === "recovery-preflight") {
        // Cold staged review has no plan ID, reservation, disposition or install authority.
        return await transact(async (snapshot, evidence) => {
          let extras: Omit<JonesInstallPlanResult, "state">;
          if (disposed) extras = { refused: disposedRefusal };
          else if (!compiledIs1(req))
            extras = {
              refused: { code: "invalid-evidence", message: "Invalid recovery preflight binding." },
            };
          else if (snapshot.readOnly !== undefined)
            extras = {
              refused: {
                code: "storage",
                message: "Native plan storage is held; no recovery review was granted.",
              },
            };
          else if (
            req.input.environmentId !== options.localEnvironmentId() ||
            req.input.environmentId !== evidence.environmentId
          )
            extras = {
              refused: {
                code: "invalid-evidence",
                message: "Recovery preflight must target this native Laptop environment.",
              },
            };
          else {
            try {
              extras = { preflight: await options.controller.recoveryPreflight(req.input) };
            } catch (cause) {
              extras = {
                refused: {
                  code:
                    cause instanceof RecoveryPreflightRefused &&
                    cause.code === "recovery-preflight-stale"
                      ? "invalid-evidence"
                      : "unsupported",
                  message:
                    cause instanceof RecoveryPreflightRefused
                      ? `${cause.code}: ${cause.message}`
                      : "Native recovery inspection could not be proved. Stop; free space and review again.",
                },
              };
            }
          }
          return {
            document: snapshot.document,
            dispositions: snapshot.dispositions,
            result: { state: stateOf(snapshot, evidence), ...extras },
          };
        });
      }
      const result = await options.store.transact<JonesInstallPlanResult>(async (snapshot) => {
        const startup = startupRecoveryFor(snapshot);
        const evidence = await options.controller.laptopEvidence(startup?.preimage);
        const inspected = startup?.operation;
        if (disposed)
          return {
            ...snapshot,
            result: {
              state: stateOf(snapshot, evidence),
              ...(req.type === "read" ? {} : { refused: disposedRefusal }),
            },
          };
        let { document, dispositions } = await reconcileJournal(snapshot, evidence, inspected);
        const beforeAdmission = document;
        const beforeDispositions = dispositions;
        const archived =
          "planId" in req
            ? closedPlans(document).find((entry) => entry.planId === req.planId)
            : undefined;
        const recoverArchived =
          archived !== undefined &&
          (req.type === "report" ||
            (req.type === "claim" && (req.step === "stop" || req.step === "fence")) ||
            (req.type === "laptop" && (req.action === "stop" || req.action === "abandon-stage")) ||
            (req.type === "abandon-device" && req.phase === "finish"));
        let plan = recoverArchived ? archived : document.current;
        const command = "command" in req ? req.command : undefined;
        const laptopOptions =
          req.type === "start" || req.type === "edit"
            ? req.laptop
            : req.type === "laptop"
              ? req
              : undefined;
        const validRequest =
          (laptopOptions?.migrationSeconds === undefined ||
            laptopOptions.extendedMigration === undefined) &&
          (req.type === "claim" ||
          req.type === "report" ||
          req.type === "reconcile-orphan" ||
          req.type === "set-migration-limit"
            ? Option.isSome(decodeExactRequest(req))
            : compiledIs1(req));
        if (validRequest && command !== undefined) {
          const recorded = document.commands?.find(
            (entry) => entry.receipt.command.commandId === command.commandId,
          );
          if (recorded !== undefined) {
            document = commitRevision(snapshot.document, document);
            return {
              document,
              dispositions,
              result:
                recorded.body === commandBody(req)
                  ? { state: stateOf(snapshot, evidence, document), command: recorded.receipt }
                  : {
                      state: stateOf(snapshot, evidence, document),
                      refused: {
                        code: "invalid-evidence" as const,
                        message:
                          "This client command identity is already bound to a different request.",
                      },
                    },
            };
          }
          if ((document.commands?.length ?? 0) >= JONES_INSTALL_PLAN_COMMAND_LIMIT) {
            document = commitRevision(snapshot.document, document);
            return {
              document,
              dispositions,
              result: {
                state: stateOf(snapshot, evidence, document),
                command: {
                  command,
                  bodyHash: commandBody(req),
                  requestType: req.type as "start" | "edit" | "laptop" | "claim",
                  ...(command.planId === undefined ? {} : { planId: command.planId }),
                  outcome: "refused" as const,
                  code: "command-capacity",
                },
                refused: {
                  code: "bounds" as const,
                  message: "The retained client command history is full; no action was granted.",
                },
              },
            };
          }
        }
        let extras: Omit<JonesInstallPlanResult, "state"> = {};
        const refuse = (
          code: NonNullable<JonesInstallPlanResult["refused"]>["code"],
          message: string,
        ) => {
          extras = { refused: { code, message } };
        };
        const save = (next: JonesInstallPlan) => {
          plan = next;
          document = replaceRetainedPlan(document, next);
        };
        const close = (closed: JonesInstallPlan) => {
          document = archiveCurrent(document, { ...closed, revision: closed.revision + 1 });
          plan = null;
        };
        const replaceOperation = (
          deviceIndex: number,
          index: number,
          operation: JonesInstallPlanHostOperation,
        ) => {
          const current = plan!;
          save({
            ...current,
            revision: current.revision + 1,
            devices: current.devices.map((device, i) =>
              i !== deviceIndex
                ? device
                : {
                    ...device,
                    operations: device.operations.map((old, j) => (j === index ? operation : old)),
                  },
            ),
          });
        };
        const pendingLaptop = () => plan!.laptop.operations.some(localPending);
        const recordLaptop = async (
          action: "download" | "stop" | "install",
          review?: JonesInstallPlanReview,
          stopOperationId?: string,
        ) => {
          const current = plan!;
          if (current.hostOnly === true)
            return refuse("not-selectable", "This plan only updates the selected servers.");
          if (action !== "stop" && current.laptop.gatePause === true)
            return refuse("gate-closed", PAUSED_GATE_MESSAGE);
          if (
            current.laptop.operations.length >=
            (action === "download" ? MAX_OPERATIONS - 1 : MAX_OPERATIONS)
          )
            return refuse("bounds", "The Laptop operation history is full.");
          if (
            action !== "stop" &&
            (laptopHasOrphan(document, current.laptop.environmentId) ||
              pendingLaptop() ||
              (current.laptop.stageAbandonment !== undefined &&
                current.laptop.stageAbandonment.status !== "retired"))
          )
            return refuse("outstanding-operation", "Laptop work still requires settlement.");
          const native = options.controller.state.jones;
          const pending = document.pendingMigration;
          const migrationTarget = migrationTargetFor(document, evidence);
          const usePending =
            req.type === "start" &&
            pending !== undefined &&
            pending.generation === evidence.activeGeneration &&
            pending.environmentId === current.laptop.environmentId &&
            sameCandidate(pending.target, current.target) &&
            sameCandidate(current.target, migrationTarget);
          const migration = migrationOptions(laptopOptions, usePending ? pending : current.laptop);
          if (
            action !== "stop" &&
            migration.migrationSeconds !== undefined &&
            !sameCandidate(current.target, migrationTarget)
          )
            return refuse(
              "not-selectable",
              "Refresh the native Laptop build before choosing a migration limit.",
            );
          let of: string | undefined;
          let prebinding: JonesInstallPlanLaptopOperation["prebinding"];
          if (action === "download") {
            if (
              native?.provenance?.sourceSha !== current.target.sourceSha ||
              native.provenance.sourceTree !== current.target.sourceTree ||
              (current.target.laptopArtifactId !== undefined &&
                (native.provenance.artifactId !== current.target.laptopArtifactId ||
                  native.provenance.version !== current.target.version)) ||
              !native.capability.download ||
              native.stagedHandle !== undefined
            )
              return refuse(
                "not-selectable",
                "The native download candidate does not match this plan.",
              );
          } else if (action === "install") {
            if (
              (automatic !== undefined && !automaticBinding(automatic, current, evidence)) ||
              review === undefined ||
              !Number.isFinite(Date.parse(review.reviewedAt)) ||
              options.now() - Date.parse(review.reviewedAt) > LEASE_MS ||
              Date.parse(review.reviewedAt) > options.now() ||
              review.targetSource !== current.target.sourceSha ||
              evidence.environmentId !== current.laptop.environmentId ||
              evidence.activeGeneration === undefined ||
              evidence.activeSource !== review.expectedInstalledSource ||
              evidence.activeTree === undefined ||
              verificationBlocked(evidence) ||
              !options.controller.isStaged({ ...review, targetTree: current.target.sourceTree })
            )
              return refuse(
                "invalid-evidence",
                "Review the current native stage before installing.",
              );
            if (review.recovery !== undefined) {
              try {
                await options.controller.validateRecoveryReview(
                  {
                    environmentId: current.laptop.environmentId,
                    stagedHandle: review.stagedHandle,
                    currentVersion: review.currentVersion,
                    expectedInstalledSource: review.expectedInstalledSource,
                  },
                  review.recovery,
                );
              } catch (cause) {
                return refuse(
                  cause instanceof RecoveryPreflightRefused &&
                    cause.code !== "recovery-preflight-stale"
                    ? "unsupported"
                    : "invalid-evidence",
                  cause instanceof RecoveryPreflightRefused
                    ? `${cause.code}: ${cause.message}`
                    : "Native recovery review could not be proved. Stop; review again.",
                );
              }
            }
            prebinding = {
              fromGeneration: evidence.activeGeneration,
              fromSource: evidence.activeSource,
              fromTree: evidence.activeTree,
              stagedHandle: review.stagedHandle,
            };
          } else {
            if (stopOperationId === undefined)
              return refuse(
                "invalid-evidence",
                "Stop needs the current Laptop download ID. Refresh Update Status and try again.",
              );
            const latest = current.laptop.operations.findLast(
              (operation) => operation.step === "download",
            );
            if (latest?.operationId !== stopOperationId)
              return refuse("invalid-evidence", "The Laptop download changed. Check it again.");
            if (
              latest.result?.status === "completed" &&
              current.laptop.autoInstall === true &&
              current.laptop.operations.at(-1) === latest &&
              active.has(latest.operationId)
            ) {
              // The transfer won the race, but its pending automatic review can still be stopped.
              save(holdAutoInstall(current));
              dispositions = markLaptopStopped(dispositions, current);
              return;
            }
            if (!localPending(latest) || latest.result?.status === "held")
              return refuse("outstanding-operation", "No running Laptop transfer can be stopped.");
            if (current.laptop.operations.some((operation) => operation.of === latest.operationId))
              return refuse("claimed", "Stop was already requested for this download.");
            of = latest.operationId;
          }
          const operationId = options.uuid();
          const operation: JonesInstallPlanLaptopOperation = {
            operationId,
            step: action,
            requestedAt: now(),
            ...(action === "install" ? migration : {}),
            ...(of === undefined ? {} : { of }),
            ...(review === undefined ? {} : { review }),
            ...(prebinding === undefined ? {} : { prebinding }),
            result: { status: action === "stop" ? "stop-requested" : "running", at: now() },
          };
          save({
            ...current,
            revision: current.revision + 1,
            laptop: {
              ...withoutLaptopOptions(current.laptop),
              ...(action === "download" &&
              (laptopOptions?.autoInstall ?? current.laptop.autoInstall) === true
                ? { autoInstall: true }
                : {}),
              ...(action === "download" ? migration : {}),
              ...(action === "download" &&
              migration.migrationSeconds !== undefined &&
              evidence.activeGeneration !== undefined
                ? { migrationGeneration: evidence.activeGeneration }
                : {}),
              operations: [...current.laptop.operations, operation],
            },
          });
          // An explicit retry has its own permit. It must not clear the background suppression
          // before its reservation commits, since dispositions are written ahead of the plan.
          if (action === "stop") dispositions = markLaptopStopped(dispositions, current);
          effect = {
            planId: current.planId,
            operationId,
            action,
            target: current.target,
            ...(action === "download" &&
            matchesLaptopBuild(current, native) &&
            options.controller.stagedBuild === undefined
              ? { from: evidence }
              : {}),
            ...(automatic === undefined ? {} : { automatic }),
            ...migrationOptions(operation),
            ...(review === undefined ? {} : { review }),
            ...(of === undefined ? {} : { of }),
            ...(native?.provenance === undefined
              ? {}
              : { artifactId: native.provenance.artifactId }),
          };
        };
        const commandMatches = () => {
          if (command === undefined) return true;
          if (req.type === "start")
            return (
              command.targetSource === req.target.sourceSha &&
              command.planId === undefined &&
              command.expectedRevision === undefined &&
              (command.environmentId === evidence.environmentId
                ? req.laptop !== undefined &&
                  (command.action === "install") === (req.laptop.action === "install") &&
                  command.stagedHandle === req.laptop.review?.stagedHandle
                : req.select.some((s) => s.environmentId === command.environmentId) &&
                  command.action !== "install")
            );
          if (
            plan === null ||
            command.targetSource !== plan.target.sourceSha ||
            command.planId !== plan.planId ||
            ((req.type === "laptop" || req.type === "claim") &&
              req.expectedRevision !== undefined &&
              command.expectedRevision !== req.expectedRevision)
          )
            return false;
          if (req.type === "edit")
            return (
              command.action !== "install" &&
              command.expectedRevision === req.expectedRevision &&
              req.select.some((s) => s.environmentId === command.environmentId)
            );
          if (req.type === "laptop")
            return (
              command.environmentId === plan.laptop.environmentId &&
              command.expectedRevision === plan.revision &&
              (command.action === "install") === (req.action === "install") &&
              (req.action === "download" || req.action === "install") &&
              command.stagedHandle === req.review?.stagedHandle
            );
          if (req.type === "claim")
            return (
              command.environmentId === req.environmentId &&
              command.expectedRevision === plan.revision &&
              (command.action === "install") === (req.step === "install") &&
              (req.step === "download" || req.step === "install") &&
              command.stagedHandle === req.review?.stagedHandle
            );
          return false;
        };
        const boundCommand = validRequest && commandMatches();
        if (!validRequest) refuse("invalid-evidence", "Invalid plan request.");
        else if (snapshot.readOnly !== undefined) {
          if (req.type !== "read")
            refuse(
              snapshot.readOnly.code === "newer-schema" ? "newer-schema" : "storage",
              snapshot.readOnly.message,
            );
        } else if (!boundCommand)
          refuse(
            "invalid-evidence",
            "The client command does not match the current native action binding.",
          );
        else if (req.type === "read") {
          /* Gate and native reconciliation above are the only changes. */
        } else if (req.type === "set-migration-limit") {
          const target = migrationTargetFor(document, evidence);
          if (
            req.expectedDocumentRevision !== documentRevision(snapshot.document) ||
            document !== snapshot.document
          )
            refuse(
              "stale-revision",
              "The native journal changed. Refresh the Laptop before trying again.",
            );
          else if (
            target === undefined ||
            !sameCandidate(req.target, target) ||
            req.expectedGeneration !== evidence.activeGeneration ||
            req.environmentId !== evidence.environmentId ||
            evidence.activeGeneration === undefined
          )
            refuse(
              "not-selectable",
              "Refresh the current Laptop build before setting its migration limit.",
            );
          else if (plan === null) {
            document = {
              ...document,
              pendingMigration: {
                target,
                generation: evidence.activeGeneration,
                environmentId: req.environmentId,
                migrationSeconds: req.migrationSeconds,
              },
            };
          } else {
            save({
              ...plan,
              revision: plan.revision + 1,
              laptop: withMigration(
                plan.laptop,
                { migrationSeconds: req.migrationSeconds },
                evidence.activeGeneration,
              ),
            });
          }
        } else if (req.type === "read-history") {
          if (archived === undefined) refuse("plan-mismatch", "This closed plan is unavailable.");
          else extras = { historyPlan: archived };
        } else if (req.type === "reconcile-orphan") {
          const entries = document.commands ?? [];
          const entry = entries.find(({ receipt }) => receipt.command.commandId === req.commandId);
          if (entry?.body !== req.bodyHash)
            refuse("invalid-evidence", "This proof does not match the retained client command.");
          else if (
            entry.orphanReceipt !== undefined &&
            validateReceipt(entry.orphanReceipt, req.receipt)
          )
            extras = { command: entry.receipt };
          else if (
            !orphanedPlanCommands(document).includes(entry) ||
            !matchesOrphanReceipt(entry.receipt, req.receipt)
          )
            refuse(
              "invalid-evidence",
              "The retained command needs an exact terminal host receipt.",
            );
          else {
            const receipt = {
              ...entry.receipt,
              outcome: "terminal" as const,
              ...(req.receipt.code === undefined ? {} : { code: req.receipt.code }),
            };
            document = {
              ...document,
              commands: entries.map((old) =>
                old === entry ? { ...old, receipt, orphanReceipt: req.receipt } : old,
              ),
            };
            extras = { command: receipt };
          }
        } else if (req.type === "publication") {
          const environmentId = options.localEnvironmentId();
          const running = verifiedRunningLaptop(evidence, environmentId, options.now());
          const heldEnvironments = [
            ...new Set([
              ...retainedPlans(document)
                .filter((entry) => entry.hostOnly === true)
                .flatMap((entry) =>
                  entry.devices
                    .filter(
                      (device) =>
                        (entry === document.current && device.membership === "selected") ||
                        deviceHasRecoveryDuty(device),
                    )
                    .map((device) => device.environmentId),
                ),
              ...orphanedPlanCommands(document)
                .filter(({ receipt }) => receipt.requestType === "claim")
                .map(({ receipt }) => receipt.command.environmentId),
            ]),
          ];
          const holds =
            heldEnvironments.length > 0 && req.acceptHostOnlyHolds === 1
              ? { heldEnvironments }
              : {};
          const code = verificationBlocked(evidence)
            ? "blocked"
            : evidence.activeSource === undefined ||
                evidence.activeTree === undefined ||
                evidence.environmentId === undefined ||
                evidence.environmentId !== environmentId
              ? "unavailable"
              : dispositions.targets.some(
                    (target) =>
                      target.targetSource === evidence.activeSource &&
                      isPlanManagedDisposition(target),
                  ) ||
                  (heldEnvironments.length > 0 && req.acceptHostOnlyHolds !== 1)
                ? "plan-managed"
                : running === undefined ||
                    (running.ordinaryRecovery !== undefined && req.acceptOrdinaryRecovery !== 1)
                  ? "unproved"
                  : undefined;
          const unprovedReason =
            code === "unproved" && evidence.ordinaryRecoveryUnproved !== undefined
              ? ` Ordinary recovery proof: ${evidence.ordinaryRecoveryUnproved}.`
              : "";
          extras = {
            publication:
              code === undefined
                ? {
                    kind:
                      running!.ordinaryRecovery !== undefined ? "ordinary-verified" : "committed",
                    source: {
                      repository: running!.target.repository,
                      sha: running!.target.sourceSha,
                      tree: running!.target.sourceTree,
                    },
                    ...holds,
                  }
                : {
                    kind: "withheld",
                    code,
                    message: `${PUBLICATION_WITHHELD_MESSAGE}${unprovedReason}`,
                    ...holds,
                  },
          };
        } else if (req.type === "start") {
          const environmentId = options.localEnvironmentId();
          const expectedGeneration = req.expectedRunningGeneration;
          const held = req.select.filter((selection) =>
            heldByClosedPlan(document, selection.environmentId),
          );
          const prior =
            evidence.environmentId === environmentId &&
            (evidence.committedTransactionId !== undefined ||
              ordinaryProof(evidence) !== undefined) &&
            !verificationBlocked(evidence) &&
            evidence.activeSource === req.target.sourceSha &&
            evidence.activeTree === req.target.sourceTree;
          if (
            req.migrationBinding !== undefined &&
            (req.migrationBinding.generation !== evidence.activeGeneration ||
              req.migrationBinding.documentRevision !== documentRevision(snapshot.document) ||
              document !== snapshot.document)
          )
            refuse("stale-revision", "Laptop startup options changed. Review this update again.");
          else if (plan?.laptop.gatePause === true) refuse("gate-closed", PAUSED_GATE_MESSAGE);
          else if (
            plan !== null &&
            (expectedGeneration !== undefined ||
              req.target.laptopArtifactId !== undefined ||
              !canSupersede(plan) ||
              planHasLaptopRecoveryDuty(plan))
          )
            refuse("plan-active", "Finish the current plan before starting another.");
          else if (
            expectedGeneration !== undefined &&
            (req.laptop !== undefined ||
              req.target.laptopArtifactId !== undefined ||
              req.target.buildStartedAt !== undefined ||
              verifiedRunningLaptop(evidence, environmentId, options.now())?.generation !==
                expectedGeneration ||
              evidence.activeVersion !== req.target.version ||
              !prior)
          )
            refuse("invalid-evidence", "The verified running Laptop build changed. Check again.");
          else if (
            laptopHasOrphan(document, environmentId) ||
            closedPlans(document).some(planHasLaptopRecoveryDuty)
          )
            refuse(
              "outstanding-operation",
              "An earlier plan's Laptop work still needs native verification.",
            );
          else if (
            (req.laptop === undefined && held.length > 0 && held.length === req.select.length) ||
            held.some((selection) => selection.environmentId === command?.environmentId)
          )
            refuse("outstanding-operation", DEVICE_RECOVERY_HOLD);
          else if (environmentId === undefined || evidence.activeVersion === undefined)
            refuse("unsupported", "The native Laptop identity is unavailable.");
          else if (req.laptop === undefined && !prior)
            refuse("laptop-action-required", "Start with a Laptop action.");
          else if (
            new Set(req.select.map((s) => s.environmentId)).size !== req.select.length ||
            req.select.some(
              (s) =>
                s.environmentId === environmentId ||
                (s.route === "follower-operations" && s.enrollmentId === undefined),
            )
          )
            refuse("not-selectable", "The selected device route is invalid.");
          else {
            const next = startPlan({
              planId: options.uuid(),
              origin: req.origin,
              target: req.target,
              from: {
                version: evidence.activeVersion,
                ...(evidence.activeSource === undefined
                  ? {}
                  : { sourceSha: evidence.activeSource }),
              },
              laptopEnvironmentId: environmentId,
              select: req.select.filter((selection) => !held.includes(selection)),
              now: now(),
            });
            const disposition = dispositions.targets.find(
              (target) => target.targetSource === req.target.sourceSha,
            );
            if (disposition !== undefined && disposition.targetTree !== req.target.sourceTree)
              refuse("invalid-evidence", "The retained target tree differs from this plan.");
            else if (
              expectedGeneration === undefined &&
              disposition === undefined &&
              dispositions.targets.length >= MAX_PLAN_DISPOSITIONS
            )
              refuse("bounds", "The retained target disposition history is full.");
            if (extras.refused === undefined) {
              if (expectedGeneration === undefined && disposition === undefined)
                dispositions = {
                  ...dispositions,
                  targets: [
                    ...dispositions.targets,
                    {
                      targetSource: req.target.sourceSha,
                      targetTree: req.target.sourceTree,
                      planId: next.planId,
                      createdAt: now(),
                    },
                  ],
                };
              if (plan !== null) close({ ...plan, supersededAt: now() });
              document = {
                ...document,
                current: gate(
                  expectedGeneration === undefined ? next : { ...next, hostOnly: true },
                  evidence,
                ),
              };
              plan = document.current;
              if (req.laptop !== undefined)
                await recordLaptop(req.laptop.action, req.laptop.review);
              if (document.pendingMigration !== undefined)
                document = withoutPendingMigration(document);
              // A refused first action must not leave a newly created plan or disposition behind.
              if (extras.refused !== undefined) {
                document = beforeAdmission;
                dispositions = beforeDispositions;
                plan = document.current;
              } else if (held.length > 0) {
                extras = {
                  applied: held.map(({ environmentId }) => ({
                    environmentId,
                    result: "not-selectable",
                    reason: DEVICE_RECOVERY_HOLD,
                  })),
                };
              }
            }
          }
        } else if (
          plan === null ||
          req.planId !== plan.planId ||
          (!recoverArchived && (plan.dismissedAt !== undefined || plan.supersededAt !== undefined))
        )
          refuse("plan-mismatch", "This is not the current plan.");
        else if (
          (req.type === "claim" || req.type === "laptop") &&
          (recoverArchived || req.expectedRevision !== undefined) &&
          req.expectedRevision !== plan.revision
        )
          refuse(
            "stale-revision",
            "The plan changed. Refresh the exact operation before trying again.",
          );
        else if (req.type === "edit") {
          const autoInstallIds = req.autoInstall?.map((entry) => entry.environmentId) ?? [];
          const latest = plan.laptop.operations.at(-1);
          const native = options.controller.state.jones;
          const downloading =
            latest?.step === "download" &&
            latest.result?.status === "running" &&
            active.has(latest.operationId);
          if (
            req.laptop !== undefined &&
            (plan.hostOnly === true ||
              (req.laptop.migrationSeconds !== undefined &&
                !sameCandidate(plan.target, migrationTargetFor(document, evidence))) ||
              (req.laptop.autoInstall === true &&
                (native === undefined ||
                  !matchesLaptopBuild(plan, native) ||
                  native.stagedHandle !== undefined ||
                  plan.laptop.autoInstallHold !== undefined ||
                  (!downloading && (native.phase !== "available" || pendingLaptop())) ||
                  plan.laptop.gate !== undefined ||
                  plan.laptop.gateClosed !== undefined)) ||
              (latest?.step === "install" && localPending(latest)))
          )
            refuse(
              "not-selectable",
              "Choose automatic install before the Laptop download finishes.",
            );
          else if (
            req.select.some(
              (s) =>
                s.environmentId === plan!.laptop.environmentId ||
                (s.route === "follower-operations" && s.enrollmentId === undefined),
            ) ||
            autoInstallIds.some((id) => id === plan!.laptop.environmentId) ||
            new Set(autoInstallIds).size !== autoInstallIds.length
          )
            refuse("not-selectable", "The selected device route is invalid.");
          else {
            const held = new Set(
              req.select
                .filter((selection) => heldByClosedPlan(document, selection.environmentId))
                .map((selection) => selection.environmentId),
            );
            const edited = applyEdit(
              plan,
              {
                ...req,
                select: req.select.filter((selection) => !held.has(selection.environmentId)),
                deselect: req.deselect.filter((environmentId) => !held.has(environmentId)),
              },
              now(),
            );
            if (edited.refused !== undefined)
              refuse(edited.refused, "The plan changed or reached its device bound.");
            else if (edited.applied.length + held.size > 16)
              refuse("bounds", "The plan reached its device bound.");
            else if (command !== undefined && held.has(command.environmentId))
              refuse("outstanding-operation", DEVICE_RECOVERY_HOLD);
            else {
              const laptop = edited.plan.laptop;
              if (
                req.laptop !== undefined &&
                ((req.laptop.autoInstall !== undefined &&
                  req.laptop.autoInstall !== (laptop.autoInstall === true)) ||
                  (req.laptop.migrationSeconds !== undefined &&
                    req.laptop.migrationSeconds !== laptop.migrationSeconds) ||
                  (req.laptop.extendedMigration !== undefined &&
                    (laptop.migrationSeconds !== undefined ||
                      req.laptop.extendedMigration !== (laptop.extendedMigration === true))))
              ) {
                save({
                  ...edited.plan,
                  revision: plan.revision + 1,
                  laptop: {
                    ...withMigration(
                      laptop,
                      migrationOptions(req.laptop, laptop),
                      req.laptop.migrationSeconds === undefined
                        ? laptop.migrationGeneration
                        : evidence.activeGeneration,
                    ),
                    ...(req.laptop.autoInstall === undefined
                      ? {}
                      : { autoInstall: req.laptop.autoInstall }),
                  },
                });
              } else if (edited.plan !== plan) save(edited.plan);
              extras = {
                applied: [
                  ...edited.applied,
                  ...Array.from(held, (environmentId) => ({
                    environmentId,
                    result: "not-selectable" as const,
                    reason: DEVICE_RECOVERY_HOLD,
                  })),
                ],
              };
            }
          }
        } else if (req.type === "laptop") {
          if (
            !recoverArchived &&
            req.action !== "stop" &&
            closedPlans(document).some(planHasLaptopRecoveryDuty)
          )
            refuse(
              "outstanding-operation",
              "An earlier plan's Laptop work still needs native verification.",
            );
          else if (req.action === "preflight") {
            const native = options.controller.state.jones;
            const staged = options.controller.stagedBuild;
            if (
              pendingLaptop() ||
              evidence.environmentId !== plan.laptop.environmentId ||
              native?.environmentId !== plan.laptop.environmentId ||
              staged === undefined ||
              !options.controller.isStaged({
                targetSource: plan.target.sourceSha,
                targetTree: plan.target.sourceTree,
              }) ||
              native.installedSource === undefined ||
              native.capability.recoveryPolicy !== 1
            )
              refuse(
                "invalid-evidence",
                "The current staged Laptop identity is not available for recovery review.",
              );
            else {
              try {
                extras = {
                  preflight: await options.controller.recoveryPreflight({
                    environmentId: plan.laptop.environmentId,
                    stagedHandle: staged.handle,
                    currentVersion: options.controller.state.currentVersion,
                    expectedInstalledSource: native.installedSource.sha,
                  }),
                };
              } catch (cause) {
                refuse(
                  cause instanceof RecoveryPreflightRefused &&
                    cause.code === "recovery-preflight-stale"
                    ? "invalid-evidence"
                    : "unsupported",
                  cause instanceof RecoveryPreflightRefused
                    ? `${cause.code}: ${cause.message}`
                    : "Native recovery inspection could not be proved. Stop; free space and review again.",
                );
              }
            }
          } else if (req.action === "abandon-stage") {
            const download = plan.laptop.operations.findLast((op) => op.step === "download");
            const handle = download?.createdStagedHandle;
            const previousSelection = plan.laptop.stageAbandonment;
            if (
              active.size > 0 ||
              pendingLaptop() ||
              plan.laptop.gate !== undefined ||
              evidence.environmentId !== plan.laptop.environmentId ||
              options.controller.busy !== null ||
              download?.result?.status !== "completed" ||
              handle === undefined ||
              handle !== options.controller.stagedBuild?.handle ||
              (req.operationId !== undefined && req.operationId !== download.operationId) ||
              (recoverArchived &&
                (req.operationId !== download.operationId ||
                  previousSelection?.operationId !== download.operationId ||
                  previousSelection.status === "retired" ||
                  previousSelection.handle !== handle))
            )
              refuse(
                "invalid-evidence",
                "Only the current Laptop stage created by this plan can be discarded.",
              );
            else {
              const operationId = download.operationId;
              const selectionName = await options.controller
                .laptopStageSelectionName(handle)
                .catch(() => undefined);
              if (
                selectionName === undefined ||
                (previousSelection !== undefined &&
                  previousSelection.status !== "retired" &&
                  previousSelection.selectionName !== selectionName)
              ) {
                refuse(
                  "invalid-evidence",
                  "The native Laptop selection could not be verified. Refresh it and try again.",
                );
              } else {
                save({
                  ...plan,
                  revision: plan.revision + 1,
                  laptop: {
                    ...withoutLaptopOptions(plan.laptop),
                    stageAbandonment: { operationId, handle, selectionName, status: "pending" },
                  },
                });
                dispositions = markLaptopStopped(dispositions, plan);
                effect = {
                  planId: plan.planId,
                  operationId,
                  action: "abandon-stage",
                  target: plan.target,
                  stagedHandle: handle,
                };
              }
            }
          } else await recordLaptop(req.action, req.review, req.operationId);
        } else if (req.type === "close-after-manual-install") {
          const review = manualCloseReview(plan, evidence);
          const selected = plan.devices.filter((device) => device.membership === "selected");
          if (req.expectedRevision !== plan.revision) refuse("stale-revision", "The plan changed.");
          else if (
            review === undefined ||
            req.activeGeneration !== review.activeGeneration ||
            !same(req.laptop, review.laptop)
          )
            refuse(
              "invalid-evidence",
              "The running Laptop build changed. Check the devices again.",
            );
          else if (
            active.size > 0 ||
            options.controller.busy !== null ||
            planHasLaptopRecoveryDuty(plan)
          )
            refuse(
              "outstanding-operation",
              "Check the outstanding Laptop work before closing this plan.",
            );
          else if (
            req.devices.length !== selected.length ||
            !selected.every((device) =>
              req.devices.some((observation) => observation.environmentId === device.environmentId),
            )
          )
            refuse("invalid-evidence", "The review must include each selected device.");
          else if (
            req.devices.some((reading) => {
              const age = options.now() - reading.observedAt;
              return age < 0 || age > LEASE_MS;
            })
          )
            refuse("invalid-evidence", "The device readings expired. Check the devices again.");
          else {
            close({
              ...plan,
              dismissedAt: now(),
              manualClosure: { ...review, devices: req.devices },
            });
          }
        } else if (req.type === "cancel-plan") {
          if (
            req.environmentId !== undefined &&
            (req.environmentId !== evidence.environmentId ||
              req.environmentId !== plan.laptop.environmentId)
          )
            refuse(
              "invalid-evidence",
              "The running Laptop does not match the requested environment ID.",
            );
          else if (req.expectedRevision !== plan.revision)
            refuse("stale-revision", "The plan changed.");
          else {
            dispositions = markLaptopStopped(dispositions, plan);
            close({
              ...plan,
              dismissedAt: now(),
              cancelled: true,
              cancelledFromRevision: req.expectedRevision,
            });
          }
        } else if (req.type === "dismiss") {
          if (req.expectedRevision !== plan.revision) refuse("stale-revision", "The plan changed.");
          else if (!isPlanComplete(plan))
            refuse("not-complete", "The chosen plan still has unsettled work.");
          else close({ ...plan, dismissedAt: now() });
        } else {
          const deviceIndex = plan.devices.findIndex(
            (device) => device.environmentId === req.environmentId,
          );
          const device = plan.devices[deviceIndex];
          const operations = device === undefined ? [] : deviceActiveOperations(device);
          const runningTarget = "runningTarget" in req ? req.runningTarget : undefined;
          const validRunningTarget =
            runningTarget !== undefined &&
            runningTarget.observedAt <= options.now() &&
            options.now() - runningTarget.observedAt <= LEASE_MS &&
            runningTarget.build.sourceSha === plan.target.sourceSha &&
            runningTarget.build.sourceTree === plan.target.sourceTree;
          const archivedOperationRecovery =
            recoverArchived &&
            req.type === "claim" &&
            req.explicit &&
            device?.operations.some(
              (operation) =>
                operation.operationId === req.operationId &&
                operation.request.kind === "operation-start",
            ) === true;
          if (
            device === undefined ||
            (device.membership !== "selected" &&
              req.type !== "report" &&
              !archivedOperationRecovery)
          )
            refuse("not-selectable", "This device is not selected.");
          else if (req.type === "abandon-device") {
            const download = deviceStagedReceipt(operations);
            const directive = operations.findLast(
              (operation) => operation.directive?.kind === "applied",
            );
            const release = req.directiveRelease;
            const replacement = req.stageReplacement;
            const validReplacement =
              replacement !== undefined &&
              download?.staged?.createdByOperation === true &&
              replacement.operationId === download.operationId &&
              replacement.stagedHandle !== download.staged.stagedHandle &&
              Buffer.byteLength(JSON.stringify(replacement.stagedHandle)) <= 1024 &&
              replacement.observedAt <= options.now() &&
              options.now() - replacement.observedAt <= LEASE_MS;
            if (req.expectedRevision !== plan.revision)
              refuse("stale-revision", "The plan changed. Refresh the device before abandoning.");
            else if (
              operations.some(outstanding) ||
              operations.some(
                (operation) =>
                  operation.step === "install" && operation.receipt?.phase === "completed",
              )
            )
              refuse(
                "outstanding-operation",
                "Settle the device's work before abandoning. An installed build requires a separate update.",
              );
            else if (req.phase === "begin") {
              if (heldByClosedPlan(document, device.environmentId))
                refuse("outstanding-operation", DEVICE_RECOVERY_HOLD);
              else if (download !== undefined && download.staged?.createdByOperation !== true)
                refuse(
                  "invalid-evidence",
                  "This plan cannot prove ownership of the staged selection.",
                );
              else if (!device.abandoning)
                save({
                  ...plan,
                  revision: plan.revision + 1,
                  devices: plan.devices.map((d, i) =>
                    i === deviceIndex ? { ...d, abandoning: true } : d,
                  ),
                });
            } else if (
              !device.abandoning ||
              (runningTarget !== undefined && !validRunningTarget) ||
              (replacement !== undefined && !validReplacement) ||
              (download !== undefined && !validRunningTarget && !validReplacement) ||
              (directive !== undefined &&
                (!matchesOperationTarget(plan, device, directive) ||
                  directive.request.kind !== "plan-directive" ||
                  directive.request.input.enrollmentId !== device.enrollmentId ||
                  release?.environmentId !== device.environmentId ||
                  release.enrollment?.environmentId !== device.environmentId ||
                  release.enrollment?.enrollmentId !== device.enrollmentId ||
                  !release.enrollment?.enabled ||
                  release.releasedDirectiveId !== directive.operationId ||
                  release.follower?.planDirective?.directiveId === directive.operationId))
            )
              refuse(
                "invalid-evidence",
                "The staged selection or follower directive still requires recovery.",
              );
            else {
              const {
                abandoning: _abandoning,
                ended: _ended,
                verifiedElsewhere: _verified,
                ...record
              } = device;
              save({
                ...plan,
                revision: plan.revision + 1,
                devices: plan.devices.map((d, i) =>
                  i === deviceIndex
                    ? runningTarget !== undefined
                      ? {
                          ...record,
                          verifiedElsewhere: {
                            version: runningTarget.build.version,
                            observedAt: runningTarget.observedAt,
                          },
                        }
                      : {
                          ...record,
                          membership: "removed",
                          removedAt: now(),
                          archivedOperationCount: device.operations.length,
                          ...(replacement === undefined ? {} : { stageReplacement: replacement }),
                        }
                    : d,
                ),
              });
            }
          } else if (req.type === "end") {
            const downloaded = operations.findLast((operation) => operation.step === "download");
            if (plan.revision !== req.expectedRevision)
              refuse("stale-revision", "The plan changed.");
            else if (req.runningTarget !== undefined) {
              const { build, observedAt } = req.runningTarget;
              if (!validRunningTarget || !canRecordRunningTarget(device))
                refuse(
                  "invalid-evidence",
                  "Check the exact running build and settle pending work first.",
                );
              else
                save({
                  ...plan,
                  revision: plan.revision + 1,
                  devices: plan.devices.map((d, i) =>
                    i === deviceIndex
                      ? { ...d, verifiedElsewhere: { version: build.version, observedAt } }
                      : d,
                  ),
                });
            } else if (
              downloaded?.receipt?.phase !== "completed" ||
              device.operations.some(outstanding)
            )
              refuse(
                "outstanding-operation",
                "Only a fully staged device with no outstanding work can end here.",
              );
            else
              save({
                ...plan,
                revision: plan.revision + 1,
                devices: plan.devices.map((d, i) =>
                  i === deviceIndex ? { ...d, ended: { at: now() } } : d,
                ),
              });
          } else if (req.type === "report") {
            const index = device.operations.findIndex(
              (operation) => operation.operationId === req.operationId,
            );
            const operation = device.operations[index];
            const proof = req.evidence;
            if (operation === undefined || !matchesOperationTarget(plan, device, operation))
              refuse("invalid-evidence", "No matching reservation exists.");
            else if (proof.kind === "receipt") {
              const previous = operation.receipt;
              const validation = { ledgerRead: proof.ledgerRead === true };
              const transition = {
                ledgerRead: validation.ledgerRead && operation.unsupportedReceiptVerified !== true,
              };
              const confirmUnsupported =
                validation.ledgerRead && isProvisionalUnsupportedReceipt(proof.receipt);
              if (
                operation.request.kind !== "operation-start" ||
                !validateOperationEvidence(operation.request.input, proof.receipt, validation) ||
                (previous !== undefined && !validateReceipt(previous, proof.receipt, transition)) ||
                !preservesHeldReason(previous, proof.receipt) ||
                !receiptDetailsFit(previous, proof.receipt) ||
                (proof.receipt.staged !== undefined &&
                  proof.receipt.staged.sourceTree !== plan!.target.sourceTree)
              )
                refuse("invalid-evidence", "The target receipt does not match this operation.");
              // The target owns its Stop receipt. The local Stop lease remains separate.
              else if (
                !same(previous, proof.receipt) ||
                (confirmUnsupported && operation.unsupportedReceiptVerified !== true)
              )
                replaceOperation(deviceIndex, index, {
                  ...operation,
                  receipt: proof.receipt,
                  ...(confirmUnsupported ? { unsupportedReceiptVerified: true } : {}),
                });
            } else if (operation.request.kind !== "plan-directive")
              refuse("invalid-evidence", "A directive cannot settle an operation.");
            else if (proof.kind === "directive-fence") {
              const { input } = operation.request;
              const result = proof.proof;
              if (!recoverArchived || operation.fence === undefined)
                refuse("invalid-evidence", "This closed plan has no exact directive fence grant.");
              else if (proof.expectedRevision !== plan.revision)
                refuse("stale-revision", "The closed plan changed. Refresh the original setup.");
              else if (
                !outstanding(operation) ||
                device.route !== "follower-operations" ||
                input.enrollmentId !== device.enrollmentId ||
                !validateDirectiveFenceEvidence(input, result) ||
                (result.outcome === "applied" &&
                  Buffer.byteLength(JSON.stringify(result.directive.issuedAt)) > 1024)
              )
                refuse("invalid-evidence", "The fence proof does not match this setup request.");
              else
                replaceOperation(
                  deviceIndex,
                  index,
                  result.outcome === "applied"
                    ? {
                        ...operation,
                        directive: {
                          kind: "applied",
                          observedAt: now(),
                          directive: result.directive,
                        },
                      }
                    : {
                        ...operation,
                        directiveFence: { outcome: result.outcome, observedAt: now() },
                      },
                );
            } else if (proof.kind === "directive-refused")
              refuse("invalid-evidence", "A refusal does not settle every captured setup request.");
            else if (operation.directiveFence !== undefined)
              refuse("invalid-evidence", "The original directive fence is final.");
            else if (operation.directive !== undefined) {
              if (
                operation.directive.kind !== "applied" ||
                proof.status.enrollment?.environmentId !== device.environmentId ||
                !validateDirectiveEvidence(operation.request.input, proof.status)
              )
                refuse("invalid-evidence", "Directive evidence is final.");
            } else {
              if (
                proof.status.enrollment?.environmentId !== device.environmentId ||
                !validateDirectiveEvidence(operation.request.input, proof.status) ||
                !Number.isFinite(Date.parse(proof.status.follower!.planDirective!.issuedAt)) ||
                Buffer.byteLength(JSON.stringify(proof.status.follower!.planDirective!.issuedAt)) >
                  1024
              )
                refuse("invalid-evidence", "The directive binding changed.");
              else
                replaceOperation(deviceIndex, index, {
                  ...operation,
                  directive: {
                    kind: "applied",
                    observedAt: now(),
                    directive: proof.status.follower!.planDirective!,
                  },
                });
            }
          } else if (req.type === "claim") {
            const lease = {
              claimant: req.claimant,
              reservedAt: now(),
              leaseUntil: new Date(options.now() + LEASE_MS).toISOString(),
            };
            const grant = (
              operation: JonesInstallPlanHostOperation,
              step = req.step,
            ): JonesInstallPlanGrant => ({
              planId: plan!.planId,
              environmentId: device.environmentId,
              operationId: operation.operationId,
              step,
              request: operation.request,
              leaseUntil: operation.lease.leaseUntil,
            });
            const gateOpen = plan.laptop.gate !== undefined && plan.laptop.gateClosed === undefined;
            const pending = device.operations.find(outstanding);
            const targeted =
              req.operationId === undefined
                ? undefined
                : device.operations.find((operation) => operation.operationId === req.operationId);
            const previous = pending ?? device.operations.at(-1);
            const forward = req.step !== "stop" && req.step !== "fence";
            if (forward && heldByClosedPlan(document, device.environmentId))
              refuse("outstanding-operation", DEVICE_RECOVERY_HOLD);
            else if (
              forward &&
              req.operationId !== undefined &&
              (targeted === undefined ||
                targeted !== pending ||
                !operations.includes(targeted) ||
                targeted.step !== req.step ||
                !matchesOperationTarget(plan, device, targeted))
            )
              refuse(
                "invalid-evidence",
                "No matching outstanding reservation exists for this reclaim.",
              );
            else if (forward && !gateOpen)
              refuse(
                plan.laptop.gateClosed === undefined || plan.laptop.gatePause === true
                  ? "gate-closed"
                  : "laptop-changed",
                plan.laptop.gatePause === true
                  ? PAUSED_GATE_MESSAGE
                  : "Laptop verification no longer grants this action.",
              );
            else if (req.step === "stop" || req.step === "fence") {
              const directiveFence =
                recoverArchived &&
                req.step === "fence" &&
                targeted?.request.kind === "plan-directive";
              if (
                targeted === undefined ||
                (targeted.request.kind !== "operation-start" && !directiveFence) ||
                (!archivedOperationRecovery && !operations.includes(targeted)) ||
                !matchesOperationTarget(plan, device, targeted) ||
                (req.enrollmentId !== undefined && req.enrollmentId !== device.enrollmentId) ||
                (directiveFence &&
                  (device.route !== "follower-operations" ||
                    targeted.request.input.enrollmentId !== device.enrollmentId ||
                    req.enrollmentId !== device.enrollmentId)) ||
                (recoverArchived && !req.explicit)
              )
                refuse("invalid-evidence", "No bound target operation exists.");
              else {
                const index = device.operations.indexOf(targeted);
                if (req.step === "stop") {
                  if (
                    !req.explicit ||
                    targeted.step !== "download" ||
                    targeted.receipt === undefined ||
                    !["accepted", "running", "stop-requested"].includes(targeted.receipt.phase)
                  )
                    refuse("outstanding-operation", "Only a running transfer can be stopped.");
                  else if (
                    targeted.stop !== undefined &&
                    targeted.receipt.stop !== undefined &&
                    targeted.stop.stopId !== targeted.receipt.stop.stopId
                  )
                    refuse(
                      "outstanding-operation",
                      "The host already recorded a different Stop. Read its receipt.",
                    );
                  else if (
                    targeted.stop !== undefined &&
                    targeted.stop.lease.claimant !== req.claimant &&
                    Date.parse(targeted.stop.lease.leaseUntil) > options.now()
                  )
                    refuse("claimed", "Another window owns this Stop lease.");
                  else {
                    const stop =
                      targeted.stop === undefined
                        ? { stopId: targeted.receipt.stop?.stopId ?? options.uuid(), lease }
                        : {
                            ...targeted.stop,
                            lease:
                              Date.parse(targeted.stop.lease.leaseUntil) > options.now()
                                ? targeted.stop.lease
                                : lease,
                          };
                    if (!same(targeted.stop, stop))
                      replaceOperation(deviceIndex, index, { ...targeted, stop });
                    extras = {
                      grant: {
                        ...grant(targeted),
                        request: {
                          kind: "operation-stop",
                          input: {
                            operationId: targeted.operationId,
                            environmentId: device.environmentId,
                            stopId: stop.stopId,
                          },
                        },
                        leaseUntil: stop.lease.leaseUntil,
                      },
                    };
                  }
                } else if (
                  directiveFence
                    ? !outstanding(targeted)
                    : !canFenceExpiredOperation(targeted, options.now()) ||
                      (targeted.receipt !== undefined && !archivedOperationRecovery)
                )
                  refuse(
                    "outstanding-operation",
                    directiveFence
                      ? "This setup reservation already settled."
                      : "Only an expired, unobserved reservation can be fenced.",
                  );
                else if (
                  targeted.fence !== undefined &&
                  targeted.fence.lease.claimant !== req.claimant &&
                  Date.parse(targeted.fence.lease.leaseUntil) > options.now()
                )
                  refuse("claimed", "Another window owns the fence lease.");
                else {
                  const fence =
                    targeted.fence !== undefined &&
                    Date.parse(targeted.fence.lease.leaseUntil) > options.now()
                      ? targeted.fence
                      : { lease };
                  if (targeted.fence !== fence)
                    replaceOperation(deviceIndex, index, { ...targeted, fence });
                  // Full original intent is mandatory, including action/source/correlation. No synthetic tombstone binding.
                  extras = {
                    grant: {
                      ...grant(targeted),
                      request:
                        targeted.request.kind === "plan-directive"
                          ? {
                              kind: "plan-directive-fence",
                              input: targeted.request.input,
                              expectedRevision: plan.revision,
                            }
                          : { kind: "operation-fence", input: targeted.request.input },
                      leaseUntil: fence.lease.leaseUntil,
                    },
                  };
                }
              }
            } else if (
              device.ended !== undefined ||
              device.verifiedElsewhere !== undefined ||
              device.abandoning
            )
              refuse(
                "outstanding-operation",
                "This device's update has ended or is being abandoned.",
              );
            else if (pending !== undefined) {
              const identical =
                pending.step === req.step &&
                operations.includes(pending) &&
                matchesOperationTarget(plan, device, pending) &&
                (pending.request.kind === "operation-start"
                  ? same(pending.request.input.action, req.action) &&
                    pending.request.input.expectedInstalledSource === req.expectedInstalledSource &&
                    same(pending.review, req.review) &&
                    (req.enrollmentId === undefined || req.enrollmentId === device.enrollmentId)
                  : pending.request.input.enrollmentId === req.enrollmentId &&
                    pending.request.input.enrollmentId === device.enrollmentId &&
                    pending.request.input.expectedDirectiveId === req.expectedDirectiveId);
              const leaseUntil = Date.parse(pending.lease.leaseUntil);
              const expired = leaseUntil <= options.now();
              if (
                !identical ||
                pending.fence !== undefined ||
                pending.receipt !== undefined ||
                pending.directive !== undefined
              )
                refuse("claimed", "An operation is already reserved; observe or fence it.");
              else if (
                leaseUntil > options.now() &&
                pending.lease.claimant === req.claimant &&
                (req.operationId === undefined || req.operationId === pending.operationId)
              )
                extras = { grant: grant(pending) };
              else if (
                expired &&
                pending.request.kind === "plan-directive" &&
                req.operationId === pending.operationId
              ) {
                const renewed = { ...pending, lease };
                replaceOperation(deviceIndex, device.operations.indexOf(pending), renewed);
                extras = { grant: grant(renewed) };
              } else refuse("claimed", "An operation is already reserved; observe or fence it.");
            } else if (device.operations.length >= MAX_OPERATIONS)
              refuse("bounds", "The device operation history is full.");
            else if (req.step === "directive") {
              if (
                req.operationId !== undefined ||
                device.route !== "follower-operations" ||
                req.enrollmentId === undefined ||
                req.enrollmentId !== device.enrollmentId ||
                req.expectedDirectiveId === undefined ||
                operations.some(
                  (operation) =>
                    operation.step === "directive" && operation.directive?.kind !== "refused",
                ) ||
                (!req.explicit && operations.some((operation) => operation.step === "directive"))
              )
                refuse(
                  "not-selectable",
                  "A new exact enrollment directive cannot be claimed here.",
                );
              else {
                const operationId = options.uuid();
                const operation: JonesInstallPlanHostOperation = {
                  operationId,
                  step: "directive",
                  lease,
                  request: {
                    kind: "plan-directive",
                    input: {
                      environmentId: device.environmentId,
                      enrollmentId: req.enrollmentId,
                      directiveId: operationId,
                      repository: plan.target.repository,
                      expectedDirectiveId: req.expectedDirectiveId,
                      targetSource: plan.target.sourceSha,
                      targetTree: plan.target.sourceTree,
                    },
                  },
                };
                save({
                  ...plan,
                  revision: plan.revision + 1,
                  devices: plan.devices.map((d, i) =>
                    i === deviceIndex ? { ...d, operations: [...d.operations, operation] } : d,
                  ),
                });
                extras = { grant: grant(operation) };
              }
            } else {
              const action = req.action;
              const source = action?.kind === "download" ? action.sourceSha : action?.targetSource;
              const downloaded = operations.findLast((operation) => operation.step === "download");
              const followerAdmission =
                device.route === "follower-operations"
                  ? appliedFollowerAdmission(
                      plan,
                      device,
                      operations.findLast((operation) => operation.step === "directive"),
                    )
                  : undefined;
              const admission =
                req.boundAdmission === 1
                  ? device.route === "operations"
                    ? { kind: "ordinary" as const }
                    : followerAdmission
                  : undefined;
              if (
                action === undefined ||
                req.expectedInstalledSource === undefined ||
                (req.enrollmentId !== undefined && req.enrollmentId !== device.enrollmentId) ||
                (admission?.kind === "ordinary" && device.enrollmentId !== undefined) ||
                source !== plan.target.sourceSha ||
                (req.step === "install") !== (action.kind === "install")
              )
                refuse("invalid-evidence", "The action must match this plan's target.");
              else if (
                device.route === "follower-operations" &&
                (req.boundAdmission === 1 ||
                  req.expectedInstalledSource !== plan.target.sourceSha) &&
                followerAdmission === undefined
              )
                refuse("directive-required", "Apply the manual-review directive first.");
              else if (
                req.step === "download" &&
                downloaded !== undefined &&
                ((!req.explicit && downloaded.receipt?.phase !== "fenced") ||
                  (downloaded.receipt?.phase === "completed" &&
                    downloaded.receipt.stageRetiredAt === undefined &&
                    !(
                      previous?.step === "install" &&
                      ["rolled-back", "refused", "failed", "interrupted"].includes(
                        previous.receipt?.phase ?? "",
                      )
                    )))
              )
                refuse(
                  "outstanding-operation",
                  "Another download requires an explicit retry after a proved terminal result.",
                );
              else if (
                req.step === "install" &&
                !req.explicit &&
                device.autoInstall === true &&
                deviceHasPriorInstallForLatestDownload(device)
              )
                refuse(
                  "outstanding-operation",
                  "Another install requires an explicit retry after a proved terminal result.",
                );
              else if (
                req.step === "install" &&
                ((!req.explicit && device.autoInstall !== true) ||
                  req.review === undefined ||
                  action.kind !== "install" ||
                  downloaded?.receipt?.phase !== "completed" ||
                  !matchesOperationTarget(plan, device, downloaded) ||
                  downloaded.receipt.stageRetiredAt !== undefined ||
                  downloaded.receipt.staged?.stagedHandle !== action.stagedHandle ||
                  downloaded.receipt.staged.sourceSha !== plan.target.sourceSha ||
                  downloaded.receipt.staged.sourceTree !== plan.target.sourceTree ||
                  req.review.stagedHandle !== action.stagedHandle ||
                  req.review.targetSource !== action.targetSource ||
                  req.review.currentVersion !== action.currentVersion ||
                  req.review.expectedInstalledSource !== req.expectedInstalledSource ||
                  req.review.continueRunningThreads !== action.continueRunningThreads ||
                  !same(req.review.recovery, action.recovery) ||
                  !Number.isFinite(Date.parse(req.review.reviewedAt)) ||
                  Date.parse(req.review.reviewedAt) > options.now() ||
                  options.now() - Date.parse(req.review.reviewedAt) > LEASE_MS)
              )
                refuse(
                  "invalid-evidence",
                  "Install requires a fresh review of the latest completed stage.",
                );
              else if (previous?.step === "directive" && previous.directive?.kind === "refused")
                refuse("directive-required", "The host refused its manual-review directive.");
              else {
                const operationId = options.uuid();
                const operation: JonesInstallPlanHostOperation = {
                  operationId,
                  step: req.step,
                  lease,
                  ...(req.review === undefined ? {} : { review: req.review }),
                  request: {
                    kind: "operation-start",
                    input: {
                      operationId,
                      environmentId: device.environmentId,
                      expectedInstalledSource: req.expectedInstalledSource,
                      action,
                      correlation: { planId: plan.planId, deviceKey: device.environmentId },
                      ...(admission === undefined ? {} : { admission }),
                    },
                  },
                };
                save({
                  ...plan,
                  revision: plan.revision + 1,
                  devices: plan.devices.map((d, i) =>
                    i === deviceIndex ? { ...d, operations: [...d.operations, operation] } : d,
                  ),
                });
                extras = { grant: grant(operation) };
              }
            }
          }
        }
        if (
          command !== undefined &&
          boundCommand &&
          snapshot.readOnly === undefined &&
          ["start", "edit", "laptop", "claim"].includes(req.type)
        ) {
          const local = plan?.laptop.environmentId === command.environmentId ? effect : undefined;
          const body = commandBody(req);
          const planId =
            req.type === "start"
              ? extras.refused === undefined
                ? plan?.planId
                : undefined
              : command.planId;
          const receipt = {
            command,
            bodyHash: body,
            requestType: req.type as "start" | "edit" | "laptop" | "claim",
            ...(planId === undefined ? {} : { planId }),
            ...(local !== undefined
              ? { operationId: local.operationId }
              : extras.grant === undefined
                ? {}
                : { operationId: extras.grant.operationId }),
            outcome:
              extras.refused !== undefined
                ? ("refused" as const)
                : local !== undefined || extras.grant !== undefined
                  ? ("reserved" as const)
                  : ("applied" as const),
          };
          document = {
            ...document,
            commands: [...(document.commands ?? []), { body, receipt }],
          };
          extras = { ...extras, command: receipt };
        }
        const forwardMutation =
          req.type === "set-migration-limit" ||
          req.type === "start" ||
          req.type === "edit" ||
          (req.type === "abandon-device" && req.phase === "begin") ||
          (req.type === "claim" && req.step !== "stop" && req.step !== "fence") ||
          (effect !== undefined && !recoverArchived && effect.action !== "stop");
        if (document !== beforeAdmission && (forwardMutation || command !== undefined)) {
          const admitted = admitPlanWork(
            document,
            req.type === "start" && snapshot.document.schema !== 1 && extras.refused === undefined,
          );
          if (admitted !== undefined) document = admitted;
          else {
            document = beforeAdmission;
            dispositions = beforeDispositions;
            effect = undefined;
            if (extras.refused === undefined)
              refuse("bounds", "The journal has no room for new work and its recovery evidence.");
            else extras = { refused: extras.refused };
          }
        }
        document = commitRevision(snapshot.document, refreshCommands(document));
        const queried =
          req.type === "read" && req.commandId !== undefined
            ? document.commands?.find((entry) => entry.receipt.command.commandId === req.commandId)
                ?.receipt
            : undefined;
        const result: JonesInstallPlanResult = {
          state: stateOf(snapshot, evidence, document),
          ...extras,
          ...(queried === undefined ? {} : { command: queried }),
        };
        if (effect !== undefined) active.add(effect.operationId);
        return { document, dispositions, result };
      });
      announce(result.state);
      if (effect !== undefined) void runLaptop(effect);
      return result;
    } catch (cause) {
      if (effect !== undefined) active.delete(effect.operationId);
      const evidence = await options.controller.laptopEvidence();
      const state: JonesInstallPlanState = {
        ...(lastState ?? {
          schema: 1 as const,
          current: null,
          last: null,
          laptop: evidence,
          view: { complete: false },
        }),
        laptop: evidence,
        view: { complete: false },
        readOnly: {
          code: "invalid",
          message: "The plan could not be safely stored. Existing evidence was retained.",
        },
      };
      const code = cause instanceof PlanStorageError ? cause.code : "storage";
      return {
        state,
        refused: {
          code,
          message:
            code === "bounds"
              ? "The plan reached its retained storage bound."
              : "The native plan journal is unavailable; no action was granted.",
        },
      };
    }
  };
  return {
    request: (req: JonesInstallPlanRequest) => handleRequest(req),
    recoverInterruptedCopy: async (): Promise<void> => {
      if (
        disposed ||
        options.controller.recoverAdmittedCopy === undefined ||
        options.controller.busy !== null
      )
        return;
      const copy = await options.store
        .transact(async (snapshot) => {
          const { document, readOnly } = snapshot;
          const environment = options.localEnvironmentId();
          const pending =
            readOnly === undefined && environment !== undefined
              ? retainedPlans(document).flatMap((plan) =>
                  plan.laptop.environmentId === environment &&
                  (plan === document.current ||
                    (document.current === null && planHasLaptopRecoveryDuty(plan)))
                    ? plan.laptop.operations
                        .filter(
                          (operation) =>
                            operation.step === "download" &&
                            localPending(operation) &&
                            !active.has(operation.operationId) &&
                            (operation.result?.code === "copy-admitted" ||
                              operation.result?.code === "copy-unconfirmed"),
                        )
                        .map((operation) => ({ plan, operation }))
                    : [],
                )
              : [];
          const [candidate, other] = pending;
          if (candidate === undefined || other !== undefined || environment === undefined)
            return { ...snapshot, result: undefined };
          const { worker, expectedCopy, operationId } = candidate.operation;
          const result: LaptopCopyRecovery | undefined =
            worker !== undefined &&
            expectedCopy !== undefined &&
            (options.workerAbsent ?? workerAbsent)(worker)
              ? {
                  operationId,
                  environmentId: environment,
                  target: candidate.plan.target,
                  expected: expectedCopy,
                }
              : undefined;
          return { ...snapshot, result };
        })
        .catch(() => undefined);
      // Hashing and code-signature checks may take time. They never hold the plan journal lock.
      if (copy !== undefined && !disposed && (await options.controller.recoverAdmittedCopy(copy)))
        await handleRequest({ type: "read" });
    },
    // A legacy installStaged/installPrepared caller can bypass the renderer plan.
    // The controller already owns this stage and has excluded competing installs.
    // Consume the same one-shot choice without manufacturing an install grant.
    takeDirectMigrationLimit: async (handle: string, generation: string) =>
      transact<number | undefined>(async (snapshot, evidence) => {
        const { document, readOnly } = snapshot;
        const { current, pendingMigration: pending } = document;
        const choice = current?.laptop ?? pending;
        if (!choice?.migrationSeconds) return { ...snapshot, result: undefined };
        const target = current?.target ?? pending?.target;
        if (
          disposed ||
          readOnly ||
          verificationBlocked(evidence) ||
          hasLaptopHold(document) ||
          generation !== evidence.activeGeneration ||
          choice.environmentId !== evidence.environmentId ||
          (current === null ? pending?.generation : current.laptop.migrationGeneration) !==
            generation ||
          current?.cancelled ||
          current?.hostOnly ||
          current?.laptop.gate ||
          current?.laptop.gateClosed ||
          target === undefined ||
          !sameCandidate(target, migrationCandidate()) ||
          !options.controller.isStaged({
            targetSource: target.sourceSha,
            targetTree: target.sourceTree,
            stagedHandle: handle,
          })
        )
          throw new Error("The saved startup limit requires review in Install status.");
        const next =
          current === null
            ? withoutPendingMigration(document)
            : {
                ...document,
                current: {
                  ...current,
                  revision: current.revision + 1,
                  laptop: withMigration(current.laptop, {}),
                },
              };
        return {
          ...snapshot,
          document: commitRevision(document, next),
          result: choice.migrationSeconds,
        };
      }),
    dispose: () => {
      disposed = true;
    },
    recordLaptopAdmission: async (
      operationId: string,
      expectedCopy?: LaptopCopyCandidate,
    ): Promise<void> => {
      await nativeChange(
        ownsLaptopOperation(operationId),
        (plan) => {
          const operation = plan.laptop.operations.find(
            (entry) => entry.operationId === operationId && entry.step === "download",
          );
          if (operation === undefined || !localPending(operation))
            throw new Error("The copy admission has no matching Laptop transfer.");
          if (operation.result?.code === "copy-admitted") return plan;
          return {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              operations: plan.laptop.operations.map((entry) =>
                entry === operation
                  ? {
                      ...entry,
                      ...(expectedCopy === undefined ? {} : { expectedCopy }),
                      result: { status: "running", code: "copy-admitted", at: now() },
                    }
                  : entry,
              ),
            },
          };
        },
        { required: true },
      );
    },
    recordLaptopWorker: async (input: {
      readonly operationId: string;
      readonly pid: number;
      readonly processGroup: number;
    }): Promise<void> => {
      await nativeChange(
        ownsLaptopOperation(input.operationId),
        (plan) => {
          const operation = plan.laptop.operations.find(
            (entry) => entry.operationId === input.operationId && entry.step === "download",
          );
          if (
            operation === undefined ||
            !localPending(operation) ||
            ![input.pid, input.processGroup].every((pid) => Number.isSafeInteger(pid) && pid > 1)
          )
            throw new Error("The preparation worker does not match its Laptop operation.");
          const worker = { pid: input.pid, processGroup: input.processGroup };
          if (operation.worker !== undefined && !same(operation.worker, worker))
            throw new Error("The captured preparation worker identity changed.");
          return operation.worker !== undefined
            ? plan
            : {
                ...plan,
                revision: plan.revision + 1,
                laptop: {
                  ...plan.laptop,
                  operations: plan.laptop.operations.map((entry) =>
                    entry === operation ? { ...entry, worker } : entry,
                  ),
                },
              };
        },
        { required: true },
      );
    },
    bindLaptopInstall: async (binding: LaptopInstallBinding): Promise<void> => {
      await nativeChange(
        ownsLaptopOperation(binding.operationId),
        (plan, evidence) => {
          const operation = plan.laptop.operations.find(
            (entry) => entry.operationId === binding.operationId && entry.step === "install",
          );
          const previous = plan.laptop.binding;
          if (
            disposed ||
            !active.has(binding.operationId) ||
            operation === undefined ||
            !localPending(operation) ||
            operation.review?.stagedHandle !== binding.stagedHandle ||
            binding.targetSource !== plan.target.sourceSha ||
            binding.targetTree !== plan.target.sourceTree ||
            !/^[a-f0-9]{64}$/.test(binding.transactionId) ||
            !binding.fromGeneration
          )
            throw new Error("The native install does not match its plan review.");
          if (previous?.operationId === binding.operationId) {
            if (
              operation.prebinding !== undefined ||
              !same({ ...binding, boundAt: previous.boundAt }, previous)
            )
              throw new Error("The native install binding changed.");
            return plan;
          }
          const priorOperation = plan.laptop.operations.find(
            (entry) => entry.operationId === previous?.operationId,
          );
          if (
            operation.prebinding?.fromGeneration !== binding.fromGeneration ||
            operation.worker !== undefined ||
            (previous !== undefined &&
              (priorOperation === undefined || localPending(priorOperation))) ||
            !matchesPrebinding(plan, operation, evidence)
          )
            throw new Error("The native install no longer matches its reserved Laptop preimage.");

          const { prebinding: _reservation, ...bound } = operation;
          return {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              operations: plan.laptop.operations.map((entry) =>
                entry === operation ? bound : entry,
              ),
              binding: { ...binding, boundAt: now() },
            },
          };
        },
        { required: true },
      );
      // Shutdown can race the journal write. A durable binding still needs native readback.
      if (disposed) throw new Error("The native install plan coordinator is closing.");
    },
    recordLaptopOutcome: async (outcome: LaptopNativeOutcome): Promise<void> => {
      const operationFor = (plan: JonesInstallPlan) => {
        const binding = plan.laptop.binding;
        return binding?.transactionId === outcome.transactionId
          ? plan.laptop.operations.find(
              (entry) => entry.operationId === binding.operationId && entry.step === "install",
            )
          : undefined;
      };
      await nativeChange(
        (plan) => {
          const operation = operationFor(plan);
          return operation !== undefined && localPending(operation);
        },
        (plan, _evidence, archived) => {
          const binding = plan.laptop.binding!;
          const operation = operationFor(plan)!;
          const committed =
            outcome.status === "committed" &&
            outcome.activeGeneration === binding.transactionId &&
            outcome.activeGeneration !== binding.fromGeneration &&
            outcome.activeSource === binding.targetSource &&
            outcome.activeTree === binding.targetTree;
          const rolledBack =
            outcome.status === "rolled-back" &&
            outcome.activeGeneration === binding.fromGeneration &&
            outcome.activeSource === operation.review?.expectedInstalledSource;
          const status = committed ? "committed" : rolledBack ? "rolled-back" : "held";
          const closeGate =
            !archived &&
            rolledBack &&
            plan.laptop.gate !== undefined &&
            (plan.laptop.gateClosed === undefined || plan.laptop.gatePause === true);
          if (operation.result?.status === status && !closeGate) return plan;
          const next = {
            ...plan,
            revision: plan.revision + 1,
            laptop: {
              ...plan.laptop,
              operations: plan.laptop.operations.map((entry) =>
                entry.operationId === binding.operationId
                  ? {
                      ...entry,
                      result: {
                        status,
                        at: now(),
                        ...(status === "held" ? { code: "native-binding-changed" } : {}),
                      },
                    }
                  : entry,
              ),
            },
          } satisfies JonesInstallPlan;
          if (!closeGate) return next;
          const { gatePause: _pause, ...laptop } = next.laptop;
          return {
            ...next,
            laptop: { ...laptop, gateClosed: { at: now(), reason: "rolled-back" } },
          };
        },
        {
          // A handled failure can share a transaction ID with a later attempt. Keep it as history.
          currentFallback: (plan) =>
            outcome.status === "rolled-back" && operationFor(plan)?.result?.status === "committed",
        },
      );
    },
    withUnmanagedTarget: async <A>(sourceSha: string, work: () => Promise<A>): Promise<A> =>
      transact(async (snapshot) => {
        if (
          disposed ||
          snapshot.readOnly !== undefined ||
          hasLaptopHold(snapshot.document) ||
          snapshot.dispositions.targets.some(
            (target) => target.targetSource === sourceSha && isPlanManagedDisposition(target),
          )
        )
          throw new Error("This build is managed by the update plan.");
        return { ...snapshot, result: await work() };
      }),
    preparationHeld: async (issuedOperationId?: string): Promise<boolean> => {
      const result = await options.store.transact<{ held: boolean; state?: JonesInstallPlanState }>(
        async (snapshot) => {
          if (disposed || snapshot.readOnly !== undefined)
            return { ...snapshot, result: { held: true } };
          const startup = startupRecoveryFor(snapshot);
          const evidence = await options.controller.laptopEvidence(startup?.preimage);
          const next = await reconcileJournal(snapshot, evidence, startup?.operation);
          const document = commitRevision(snapshot.document, next.document);
          return {
            ...next,
            document,
            result: {
              held: hasLaptopHold(document, issuedOperationId),
              ...(document === snapshot.document
                ? {}
                : { state: stateOf(snapshot, evidence, document) }),
            },
          };
        },
      );
      if (result.state !== undefined) announce(result.state);
      return result.held;
    },
    isPlanManaged: async (sourceSha: string): Promise<boolean> =>
      transact(async (snapshot) => ({
        ...snapshot,
        result:
          disposed ||
          snapshot.readOnly !== undefined ||
          snapshot.dispositions.targets.some(
            (target) => target.targetSource === sourceSha && isPlanManagedDisposition(target),
          ),
      })),
    /** Continuous from a Laptop download's reservation through its automatic install. */
    laptopWorkActive: (): boolean => active.size > 0,
    backgroundSuppressed: async (sourceSha: string): Promise<boolean> =>
      transact(async (snapshot) => ({
        ...snapshot,
        result:
          disposed ||
          snapshot.readOnly !== undefined ||
          hasLaptopHold(snapshot.document) ||
          snapshot.dispositions.targets.some(
            (target) => target.targetSource === sourceSha && target.laptopStopped === true,
          ) ||
          (snapshot.document.current !== null &&
            options.controller.isStaged({
              targetSource: snapshot.document.current.target.sourceSha,
              targetTree: snapshot.document.current.target.sourceTree,
            })),
      })),
  };
}
