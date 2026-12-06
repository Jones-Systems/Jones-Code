// Pure post-manual-install reconciliation of the native plan journal. The desktop coordinator
// applies it at startup and reconciliation; the headless `t3 jones install closeout` applies the
// same rules under the same journal lock when the desktop is closed or unresponsive.
import type {
  JonesInstallPlan,
  JonesInstallPlanHostOperation,
} from "@t3tools/contracts/jones/installPlan";
import type { FleetPlanDirectiveFenceEvidence } from "@t3tools/contracts/jones/fleet-updates";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import {
  MAX_PLAN_DISPOSITIONS,
  archiveCurrent,
  retainedPlans,
  type PlanDispositions,
  type PlanDocument,
} from "./installPlanStore.ts";

/** A running Laptop build proved by its active manifest and a matching launched manual receipt. */
export interface VerifiedManualInstall {
  readonly environmentId: string;
  readonly version: string;
  readonly sourceSha: string;
  readonly sourceTree: string;
  /** The active generation; its transaction is `manual-<generation>`. */
  readonly generation: string;
}

const PREVIEW = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})-preview\.(\d{8})\.(\d{1,20})(?:\.(\d{1,20}))?$/;

/**
 * Orders Jones preview versions by release, build date, run and attempt. An unrecognized version
 * has no order, so callers fail closed instead of guessing whether a build is a downgrade.
 */
function compareJonesPreviewVersions(left: string, right: string): number | undefined {
  const a = PREVIEW.exec(left);
  const b = PREVIEW.exec(right);
  if (a === null || b === null) return undefined;
  for (let index = 1; index <= 6; index++) {
    const x = BigInt(a[index] ?? "0");
    const y = BigInt(b[index] ?? "0");
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export type ManualSupersedeDecision =
  | { readonly kind: "supersede" }
  | {
      readonly kind: "keep";
      readonly reason:
        | "no-current-plan"
        | "closed"
        | "other-environment"
        | "plan-target-running"
        | "plan-start-running"
        | "not-newer";
    };

/**
 * Whether a verified manual install leaves the current plan stale. The running build must differ
 * from the plan's start and target, and be newer than the target: a manual downgrade, an
 * unordered version, or the plan's own target never supersedes it.
 */
function manualSupersedeDecision(
  plan: JonesInstallPlan | null,
  verified: VerifiedManualInstall,
): ManualSupersedeDecision {
  if (plan === null) return { kind: "keep", reason: "no-current-plan" };
  if (plan.dismissedAt !== undefined || plan.supersededAt !== undefined)
    return { kind: "keep", reason: "closed" };
  if (plan.laptop.environmentId !== verified.environmentId)
    return { kind: "keep", reason: "other-environment" };
  if (plan.target.sourceSha === verified.sourceSha)
    return { kind: "keep", reason: "plan-target-running" };
  if (plan.from.sourceSha === verified.sourceSha)
    return { kind: "keep", reason: "plan-start-running" };
  if ((compareJonesPreviewVersions(verified.version, plan.target.version) ?? 0) <= 0)
    return { kind: "keep", reason: "not-newer" };
  return { kind: "supersede" };
}

export interface ManualInstallReconciliation {
  readonly document: PlanDocument;
  readonly dispositions: PlanDispositions;
  /** Stable change names; empty when the journal already matches the verified install. */
  readonly changes: ReadonlyArray<"superseded-current" | "recorded-disposition">;
  readonly decision: ManualSupersedeDecision;
  readonly supersededPlanId?: string;
}

/**
 * Archives a stale current plan as closed by the verified manual install, keeping every
 * operation, failure and unresolved remote obligation, and records the running build's
 * disposition. Applying it twice makes no further change.
 */
export function reconcileVerifiedManualInstall(
  snapshot: { readonly document: PlanDocument; readonly dispositions: PlanDispositions },
  verified: VerifiedManualInstall,
  clock: { readonly now: string; readonly planId: () => string },
): ManualInstallReconciliation {
  let { document, dispositions } = snapshot;
  const changes: Array<"superseded-current" | "recorded-disposition"> = [];
  const current = document.current;
  const decision = manualSupersedeDecision(current, verified);
  let supersededPlanId: string | undefined;
  if (decision.kind === "supersede" && current !== null) {
    supersededPlanId = current.planId;
    document = archiveCurrent(document, {
      ...current,
      revision: current.revision + 1,
      supersededAt: clock.now,
      manualClosure: {
        laptop: {
          version: verified.version,
          sourceSha: verified.sourceSha,
          sourceTree: verified.sourceTree,
        },
        activeGeneration: verified.generation,
        devices: [],
      },
    });
    changes.push("superseded-current");
  }
  // Only record the build when this journal belongs to its Laptop environment.
  const ownsEnvironment = retainedPlans(document).every(
    (plan) => plan.laptop.environmentId === verified.environmentId,
  );
  const recorded = dispositions.targets.some(
    (target) => target.targetSource === verified.sourceSha,
  );
  if (ownsEnvironment && !recorded && dispositions.targets.length < MAX_PLAN_DISPOSITIONS) {
    dispositions = {
      ...dispositions,
      targets: [
        ...dispositions.targets,
        {
          targetSource: verified.sourceSha,
          targetTree: verified.sourceTree,
          planId: supersededPlanId ?? clock.planId(),
          createdAt: clock.now,
          verifiedManualInstall: true,
        },
      ],
    };
    changes.push("recorded-disposition");
  }
  return {
    document,
    dispositions,
    changes,
    decision,
    ...(supersededPlanId === undefined ? {} : { supersededPlanId }),
  };
}

/** Plan management of a target, excluding verified manual installs recorded by closeout. */
export const isPlanManagedDisposition = (target: PlanDispositions["targets"][number]) =>
  target.verifiedManualInstall !== true;

const equal = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left).sort();
  const other = Object.keys(right).sort();
  return (
    keys.length === other.length &&
    keys.every(
      (key, index) =>
        key === other[index] &&
        equal((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
};

export type FenceImportResult =
  | { readonly kind: "imported"; readonly document: PlanDocument }
  | { readonly kind: "unchanged"; readonly document: PlanDocument }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Records a remote host's verified `fenced` or `superseded` directive proof on the exact plan
 * directive it settles. The plan must already hold a fence grant for that directive, and the
 * proof must repeat the original request exactly; host authority is never inferred.
 */
export function importDirectiveFence(
  document: PlanDocument,
  input: {
    readonly planId: string;
    readonly environmentId: string;
    readonly directiveId: string;
    readonly proof: FleetPlanDirectiveFenceEvidence;
    readonly now: string;
  },
): FenceImportResult {
  const refuse = (reason: string): FenceImportResult => ({ kind: "refused", reason });
  const { proof } = input;
  if (proof.protocol !== 1 || (proof.outcome !== "fenced" && proof.outcome !== "superseded"))
    return refuse("Only a verified fenced or superseded host proof can be imported.");
  const plan = retainedPlans(document).find((entry) => entry.planId === input.planId);
  if (plan === undefined) return refuse("The plan ID is not retained in this journal.");
  const device = plan.devices.find((entry) => entry.environmentId === input.environmentId);
  if (device === undefined) return refuse("The plan has no device with this environment ID.");
  const index = device.operations.findIndex(
    (operation) => operation.operationId === input.directiveId,
  );
  const operation = device.operations[index];
  if (operation === undefined || operation.request.kind !== "plan-directive")
    return refuse("The plan has no directive with this ID for the device.");
  const request = operation.request.input;
  if (
    operation.step !== "directive" ||
    device.route !== "follower-operations" ||
    request.directiveId !== input.directiveId ||
    request.environmentId !== input.environmentId ||
    request.enrollmentId !== device.enrollmentId ||
    request.targetSource !== plan.target.sourceSha ||
    request.targetTree !== plan.target.sourceTree ||
    !equal(request, proof.input)
  )
    return refuse("The proof does not repeat this plan's exact directive request.");
  if (operation.directiveFence !== undefined)
    return operation.directiveFence.outcome === proof.outcome
      ? { kind: "unchanged", document }
      : refuse("The directive already has a different final fence outcome.");
  if (operation.directive !== undefined)
    return refuse("The directive already has a final host result.");
  if (operation.fence === undefined)
    return refuse("The plan never issued a fence for this directive; fence it from the Laptop.");
  const next: JonesInstallPlan = {
    ...plan,
    revision: plan.revision + 1,
    devices: plan.devices.map((entry) =>
      entry !== device
        ? entry
        : {
            ...entry,
            operations: entry.operations.map((candidate, position) =>
              position !== index
                ? candidate
                : {
                    ...candidate,
                    directiveFence: { outcome: proof.outcome, observedAt: input.now },
                  },
            ),
          },
    ),
  };
  return {
    kind: "imported",
    document:
      document.current?.planId === plan.planId
        ? { ...document, current: next }
        : document.last?.planId === plan.planId
          ? { ...document, last: next }
          : document.schema === 1
            ? document
            : {
                ...document,
                older: document.older.map((entry) => (entry.planId === plan.planId ? next : entry)),
              },
  };
}

const TERMINAL = new Set<JonesOperationReceipt["phase"]>([
  "completed",
  "rolled-back",
  "stopped",
  "refused",
  "failed",
  "blocked",
  "fenced",
  "interrupted",
]);

/** Mirrors the desktop's outstanding-operation rule for closeout reporting. */
function hostOperationUnresolved(operation: JonesInstallPlanHostOperation): boolean {
  if (operation.step === "directive")
    return operation.directive === undefined && operation.directiveFence === undefined;
  const receipt = operation.receipt;
  return (
    receipt === undefined ||
    !TERMINAL.has(receipt.phase) ||
    receipt.code === "launcher-unconfirmed" ||
    receipt.code === "launcher-unreadable" ||
    (receipt.phase === "refused" &&
      receipt.code === "unsupported" &&
      receipt.acceptedAt === undefined &&
      operation.unsupportedReceiptVerified !== true)
  );
}

export interface UnresolvedRecoveryRow {
  readonly planId: string;
  readonly target: string;
  readonly host: "laptop" | string;
  readonly operationId: string;
  readonly step: string;
  readonly current: boolean;
}

/** Every retained operation that still needs native or remote recovery. */
export function unresolvedRecoveryRows(
  document: PlanDocument,
): ReadonlyArray<UnresolvedRecoveryRow> {
  return retainedPlans(document).flatMap((plan) => {
    const current = plan === document.current;
    const base = { planId: plan.planId, target: plan.target.sourceSha, current };
    const laptop = plan.laptop.operations
      .filter(
        (operation) =>
          operation.result === undefined ||
          operation.result.code === "native-unconfirmed" ||
          ["running", "stop-requested", "held"].includes(operation.result.status),
      )
      .map((operation) => ({
        ...base,
        host: "laptop" as const,
        operationId: operation.operationId,
        step: operation.step,
      }));
    const abandonment =
      plan.laptop.stageAbandonment !== undefined &&
      plan.laptop.stageAbandonment.status !== "retired"
        ? [
            {
              ...base,
              host: "laptop" as const,
              operationId: plan.laptop.stageAbandonment.operationId,
              step: "abandon-stage",
            },
          ]
        : [];
    const devices = plan.devices.flatMap((device) =>
      device.operations.filter(hostOperationUnresolved).map((operation) => ({
        ...base,
        host: device.environmentId,
        operationId: operation.operationId,
        step: operation.step,
      })),
    );
    return [...laptop, ...abandonment, ...devices];
  });
}
