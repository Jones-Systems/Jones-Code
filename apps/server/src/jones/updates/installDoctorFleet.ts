// oxlint-disable effecttsgo/node-builtin-import -- Reads the private plan journal, the linked-environment table and volume capacity, read-only.
// `t3 jones install doctor --fleet`: a read-only preflight of the Laptop and every follower it
// would act on. Followers are probed only through their public descriptor and the existing
// authenticated fleet status read; nothing here writes to a host or bypasses its auth.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { FLEET_UPDATES_HTTP_BASE, FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type { JonesInstallPlan } from "@t3tools/contracts/jones/installPlan";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import { unresolvedRecoveryRows } from "@t3tools/shared/jones/installPlanCloseout";
import {
  closedPlans,
  type PlanDocument,
  type PlanDocumentReading,
} from "@t3tools/shared/jones/installPlanStore";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { type AttachedImage, readAttachedImages } from "./installCloseoutCli.ts";
import type {
  DoctorFinding,
  DoctorSeverity,
  RetentionInspection,
} from "./installDoctorFindings.ts";

/** Persisted name of the linked-environment table (`../peerPersistence/table.ts`). */
const PEER_LINKS_TABLE = "jones_peer_environment_links";
const DESCRIPTOR_PATH = "/.well-known/t3/environment";
/** The native helper's per-volume recovery headroom (`RECOVERY_HEADROOM` in its storage budget). */
export const RECOVERY_HEADROOM_BYTES = 256 * 1024 * 1024;
/** State files the native recovery snapshot copies beside the database. */
const RECOVERY_SETTINGS = [
  "settings.json",
  "desktop-settings.json",
  "client-settings.json",
  "saved-environments.json",
  "environment-id",
];
const MAX_CREDENTIALS_BYTES = 64 * 1024;
const READ_SCOPE_HINT =
  "Issue a short read-only token on that host (`t3 auth session issue --scopes orchestration:read --ttl 30m --token-only`) and pass it in an owner-only --fleet-credentials file.";

/** Worst first: a fleet's verdict is its worst host's verdict. */
export const FLEET_VERDICTS = [
  "HOLD",
  "COULD-NOT-INSPECT",
  "DEGRADED",
  "CLEANUP-ONLY",
  "GO",
] as const;
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];

export type FleetReachability =
  | "local"
  | "reachable"
  | "unreachable"
  | "timeout"
  | "auth-unavailable"
  | "identity-mismatch"
  | "not-a-t3-server"
  | "insecure-address"
  | "no-address";

export interface FleetFinding {
  readonly severity: DoctorSeverity;
  readonly source:
    | "doctor"
    | "transaction"
    | "retention"
    | "plan"
    | "fence"
    | "dmg"
    | "storage"
    | "links"
    | "follower"
    | "reachability";
  readonly subject: string;
  readonly reason: string;
  /** Only local proven entries: `t3 jones install doctor --fix` (without --fleet) settles them. */
  readonly fixable: boolean;
  readonly hint: string;
}

export interface FleetCapability {
  /**
   * `degraded-legacy-fallback`: the host updates without the reviewed recovery policy
   * (`recoveryPolicy: 1`), as the October 22 launchers do. Installs still work through the legacy
   * recovery path; this is expected, not a failure.
   */
  readonly status: "current" | "degraded-legacy-fallback" | "unknown" | "not-probed";
  readonly reason?: string;
  readonly check?: boolean;
  readonly download?: boolean;
  readonly install?: boolean;
  readonly exactSource?: boolean;
  readonly operations?: boolean;
  readonly boundAdmission?: boolean;
  readonly recoveryPolicy?: boolean;
  readonly abandonStage?: boolean;
  readonly planDirective?: boolean;
  readonly fencePlanDirective?: boolean;
  readonly releasePlanDirective?: boolean;
}

export interface FleetBuild {
  readonly version?: string;
  readonly sourceSha?: string;
  readonly sourceTree?: string;
}

export interface FleetStorage {
  readonly availableBytes: number;
  readonly liveDatabaseBytes: number;
  readonly copyRequiredBytes: number;
  readonly cloneRequiredBytes: number;
  readonly headroomBytes: number;
}

export interface FleetPlanSummary {
  readonly status: "absent" | "open" | "closed" | "unreadable";
  readonly planId?: string;
  readonly targetSource?: string;
  readonly targetVersion?: string;
  readonly revision?: number;
  readonly devices?: ReadonlyArray<{
    readonly label: string;
    readonly environmentId: string;
    readonly membership: string;
  }>;
  readonly unresolvedOperations: number;
  readonly unacknowledgedFences: number;
  readonly message?: string;
}

export interface FleetHostReport {
  readonly label: string;
  /** `linked`: a linked environment that is neither enrolled nor in the plan; informational. */
  readonly role: "laptop" | "follower" | "linked";
  readonly environmentId?: string;
  readonly reachability: FleetReachability;
  readonly serverVersion?: string;
  readonly build?: FleetBuild;
  readonly capability: FleetCapability;
  readonly enrolled?: boolean;
  readonly followerState?: string;
  readonly operationPhase?: string;
  readonly updatePhase?: string;
  readonly storage?: FleetStorage;
  readonly plan?: FleetPlanSummary;
  readonly attachedDmgs?: number;
  readonly findings: ReadonlyArray<FleetFinding>;
  readonly warnings: ReadonlyArray<string>;
  readonly verdict: FleetVerdict;
}

export interface FleetReport {
  readonly schema: 1;
  readonly mode: "fleet";
  readonly verdict: FleetVerdict;
  readonly exitCode: number;
  readonly hosts: ReadonlyArray<FleetHostReport>;
}

/** What was observed on the wire, kept out of the printed report; fixture export sanitizes it. */
export interface FleetObservations {
  readonly local?: {
    readonly transactions: ReadonlyArray<Record<string, unknown>>;
    readonly retention?: RetentionInspection;
  };
  readonly followers: ReadonlyMap<
    string,
    { readonly descriptor?: ExecutionEnvironmentDescriptor; readonly status?: FleetHostStatus }
  >;
}

/**
 * 2 a real blocker on any host, 3 any host could not be inspected, 1 only local fixable
 * blockers, 0 otherwise (cleanup holds and degraded legacy capability do not block).
 */
export function fleetExitCode(findings: ReadonlyArray<FleetFinding>): number {
  const blocking = findings.filter((finding) => finding.severity === "blocks-install");
  if (blocking.some((finding) => !finding.fixable)) return 2;
  if (findings.some((finding) => finding.severity === "could-not-inspect")) return 3;
  return blocking.length > 0 ? 1 : 0;
}

export function hostVerdict(
  findings: ReadonlyArray<FleetFinding>,
  capability: FleetCapability,
): FleetVerdict {
  if (findings.some((finding) => finding.severity === "blocks-install")) return "HOLD";
  if (findings.some((finding) => finding.severity === "could-not-inspect"))
    return "COULD-NOT-INSPECT";
  if (capability.status === "degraded-legacy-fallback") return "DEGRADED";
  if (findings.some((finding) => finding.severity === "holds-cleanup-only")) return "CLEANUP-ONLY";
  return "GO";
}

const worst = (verdicts: ReadonlyArray<FleetVerdict>): FleetVerdict =>
  FLEET_VERDICTS.find((verdict) => verdicts.includes(verdict)) ?? "GO";

export type LocalDoctorOutcome =
  | {
      readonly kind: "inspected";
      readonly findings: ReadonlyArray<DoctorFinding>;
      readonly retention: RetentionInspection;
      readonly transactions: ReadonlyArray<Record<string, unknown>>;
    }
  | { readonly kind: "failed"; readonly reason: string };

export type StorageReading =
  | { readonly kind: "read"; readonly availableBytes: number; readonly liveDatabaseBytes: number }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface LocalEvidence {
  readonly label: string;
  readonly environmentId?: string;
  readonly build?: FleetBuild;
  readonly doctor: LocalDoctorOutcome;
  readonly plan: PlanDocumentReading | { readonly kind: "unlocated"; readonly message: string };
  readonly images: ReadonlyArray<AttachedImage> | undefined;
  /** The install's runtime directory and its real path; a DMG under either is Jones-owned. */
  readonly runtimeRoots: ReadonlyArray<string>;
  readonly storage: StorageReading;
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * The native helper's storage budget without a staged candidate: a full-copy recovery
 * needs the live database and recovery files plus headroom; a clone needs only the headroom.
 * The candidate app is not staged yet, so it is not counted.
 */
export function storageBudget(reading: Extract<StorageReading, { kind: "read" }>): FleetStorage {
  return {
    availableBytes: reading.availableBytes,
    liveDatabaseBytes: reading.liveDatabaseBytes,
    copyRequiredBytes: reading.liveDatabaseBytes + RECOVERY_HEADROOM_BYTES,
    cloneRequiredBytes: RECOVERY_HEADROOM_BYTES,
    headroomBytes: RECOVERY_HEADROOM_BYTES,
  };
}

function storageEvidence(storage: FleetStorage): {
  readonly finding?: FleetFinding;
  readonly warning?: string;
} {
  const { availableBytes: free, copyRequiredBytes: copy, cloneRequiredBytes: clone } = storage;
  if (free < clone)
    return {
      finding: {
        severity: "blocks-install",
        source: "storage",
        subject: "free disk",
        reason: "insufficient-free-space",
        fixable: false,
        hint: `${gib(free)} free, but even clone-required recovery needs ${gib(clone)}. Free at least ${gib(clone - free)} before installing.`,
      },
    };
  if (free < copy)
    return {
      warning: `${gib(free)} free covers clone-required recovery (${gib(clone)}) but not the full-copy fallback for the ${gib(storage.liveDatabaseBytes)} live database (${gib(copy)}). If cloning is unavailable the backup copy fails; free at least ${gib(copy - free)} to keep the copy fallback.`,
    };
  return {};
}

const isOpen = (plan: JonesInstallPlan) =>
  plan.cancelled !== true && plan.dismissedAt === undefined && plan.supersededAt === undefined;

interface PlanEvidence {
  readonly summary: FleetPlanSummary;
  /** Findings keyed by the environment they concern; `undefined` is the Laptop. */
  readonly findings: ReadonlyArray<{
    readonly environmentId?: string;
    readonly finding: FleetFinding;
  }>;
  readonly devices: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>;
}

/**
 * Unresolved operations and archived directive fences the Laptop never acknowledged. A fence
 * grant without a recorded `directiveFence` outcome in a closed plan is still an open hold:
 * the follower may be fenced while the Laptop believes the directive is live.
 */
export function planEvidence(document: PlanDocument): PlanEvidence {
  const current = document.current;
  const shown = current ?? document.last;
  const fences = closedPlans(document).flatMap((plan) =>
    plan.devices.flatMap((device) =>
      device.operations
        .filter(
          (operation) =>
            operation.step === "directive" &&
            operation.fence !== undefined &&
            operation.directiveFence === undefined,
        )
        .map((operation) => ({ plan, device, operation })),
    ),
  );
  const fenced = new Set(fences.map(({ operation }) => operation.operationId));
  const rows = unresolvedRecoveryRows(document).filter((row) => !fenced.has(row.operationId));
  const labels = new Map<string, string>(
    [...(current === null ? [] : [current]), ...closedPlans(document)].flatMap((plan) =>
      plan.devices.map((device) => [device.environmentId, device.label] as const),
    ),
  );
  const findings = [
    ...fences.map(({ plan, device, operation }) => ({
      environmentId: device.environmentId,
      finding: {
        severity: "blocks-install" as const,
        source: "fence" as const,
        subject: `${device.label} directive ${operation.operationId.slice(0, 8)}`,
        reason: "unacknowledged-archived-fence",
        fixable: false,
        hint: `Archived plan ${plan.planId.slice(0, 8)} fenced this directive but never recorded the host's outcome. Read the host's fence proof and run \`t3 jones install closeout --import-fence <proof> --plan-id ${plan.planId} --environment-id ${device.environmentId} --directive-id ${operation.operationId}\`.`,
      },
    })),
    ...rows.map((row) => ({
      ...(row.host === "laptop" ? {} : { environmentId: row.host }),
      finding: {
        severity: "blocks-install" as const,
        source: "plan" as const,
        subject: `${row.host === "laptop" ? "Laptop" : (labels.get(row.host) ?? row.host)} ${row.step} ${row.operationId.slice(0, 8)}`,
        reason: row.current ? "unresolved-operation" : "unresolved-archived-operation",
        fixable: false,
        hint: row.current
          ? "The open plan still has an operation without a final receipt; let it finish or recover it from the desktop plan before installing."
          : "A closed plan kept an operation without a final receipt; recover it with `t3 jones updates` on its host before installing.",
      },
    })),
  ];
  return {
    summary: {
      status: shown === null ? "absent" : current !== null && isOpen(current) ? "open" : "closed",
      ...(shown === null
        ? {}
        : {
            planId: shown.planId,
            targetSource: shown.target.sourceSha,
            targetVersion: shown.target.version,
            revision: shown.revision,
            devices: shown.devices.map((device) => ({
              label: device.label,
              environmentId: device.environmentId,
              membership: device.membership,
            })),
          }),
      unresolvedOperations: rows.length,
      unacknowledgedFences: fences.length,
    },
    findings,
    devices:
      shown === null
        ? []
        : shown.devices
            .filter((device) => device.membership === "selected")
            .map((device) => ({ environmentId: device.environmentId, label: device.label })),
  };
}

function doctorFindingSubject(finding: DoctorFinding): string {
  if (finding.source === "retention") return "install retention";
  if (finding.source === "doctor") return "install doctor";
  const id = finding.transactionId ? ` ${finding.transactionId.slice(0, 12)}` : "";
  return `${finding.store}${id}`;
}

function localFindings(evidence: LocalEvidence): {
  readonly findings: ReadonlyArray<FleetFinding>;
  readonly warnings: ReadonlyArray<string>;
  readonly storage?: FleetStorage;
  readonly attachedDmgs?: number;
} {
  const findings: FleetFinding[] = [];
  const warnings: string[] = [];
  if (evidence.doctor.kind === "failed")
    findings.push({
      severity: "could-not-inspect",
      source: "doctor",
      subject: "install doctor",
      reason: evidence.doctor.reason,
      fixable: false,
      hint: "The local install doctor did not run; run `t3 jones install doctor` on the Laptop for details.",
    });
  else
    findings.push(
      ...evidence.doctor.findings.map((finding) => ({
        severity: finding.severity,
        source: finding.source,
        subject: doctorFindingSubject(finding),
        reason:
          finding.class === undefined ? finding.reason : `${finding.class}: ${finding.reason}`,
        fixable: finding.fixable,
        hint: finding.hint,
      })),
    );
  let attachedDmgs: number | undefined;
  if (evidence.images === undefined)
    findings.push({
      severity: "could-not-inspect",
      source: "dmg",
      subject: "attached DMGs",
      reason: "dmg-inventory-unavailable",
      fixable: false,
      hint: "`hdiutil info` did not answer, so an attached Jones-owned DMG cannot be ruled out.",
    });
  else {
    const owned = evidence.images.filter((image) =>
      evidence.runtimeRoots.some((root) => image.path.startsWith(`${root}${NodePath.sep}`)),
    );
    attachedDmgs = owned.length;
    for (const image of owned)
      findings.push({
        severity: "holds-cleanup-only",
        source: "dmg",
        subject: "attached DMG",
        reason: `${image.path} (${image.devices.join(", ")})`,
        fixable: false,
        hint: "A Jones-owned DMG is still attached; run `t3 jones updates recover-cleanup` for its held operation.",
      });
  }
  let storage: FleetStorage | undefined;
  if (evidence.storage.kind === "unavailable")
    findings.push({
      severity: "could-not-inspect",
      source: "storage",
      subject: "free disk",
      reason: evidence.storage.reason,
      fixable: false,
      hint: "Free space and the live database size could not be read, so the recovery budget is unknown.",
    });
  else {
    storage = storageBudget(evidence.storage);
    const { finding, warning } = storageEvidence(storage);
    if (finding !== undefined) findings.push(finding);
    if (warning !== undefined) warnings.push(warning);
  }
  return {
    findings,
    warnings,
    ...(storage === undefined ? {} : { storage }),
    ...(attachedDmgs === undefined ? {} : { attachedDmgs }),
  };
}

export interface FollowerTarget {
  readonly environmentId: string;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
  readonly inPlan: boolean;
}

export type FollowerProbe =
  | {
      readonly kind: "status";
      readonly origin: string;
      readonly descriptor: ExecutionEnvironmentDescriptor;
      readonly status: FleetHostStatus;
    }
  | {
      readonly kind: "descriptor-only";
      readonly origin: string;
      readonly descriptor: ExecutionEnvironmentDescriptor;
      readonly reachability: FleetReachability;
      readonly reason: string;
    }
  | { readonly kind: "failed"; readonly reachability: FleetReachability; readonly reason: string };

const IN_PROGRESS_OPERATION = new Set(["staging", "dispatching", "reconciling", "pending"]);
const BLOCKED_OPERATION = new Set(["stage-blocked", "install-blocked", "blocked"]);

function followerCapability(status: FleetHostStatus): FleetCapability {
  const update = status.update;
  const shared = {
    planDirective: status.planDirectiveProtocol === 1,
    fencePlanDirective: status.fencePlanDirective === 1,
    releasePlanDirective: status.releasePlanDirective === 1,
  };
  if (update === null)
    return { status: "unknown", reason: "The host reports no update state.", ...shared };
  const capability = update.capability;
  const matrix = {
    check: capability.check,
    download: capability.download,
    install: capability.install,
    exactSource: capability.exactSource === true,
    operations: capability.operations === 1,
    boundAdmission: capability.boundAdmission === 1,
    recoveryPolicy: capability.recoveryPolicy === 1,
    abandonStage: capability.abandonStage === 1,
    ...shared,
  };
  return capability.recoveryPolicy === 1
    ? { status: "current", ...matrix }
    : {
        status: "degraded-legacy-fallback",
        reason:
          "This supervisor predates the reviewed recovery policy (no `recoveryPolicy: 1`); installs fall back to its legacy recovery. Expected on October 22 launchers; refresh the launcher to clear it.",
        ...matrix,
      };
}

function statusFindings(subject: string, status: FleetHostStatus): ReadonlyArray<FleetFinding> {
  const findings: FleetFinding[] = [];
  const block = (reason: string, hint: string) =>
    findings.push({
      severity: "blocks-install",
      source: "follower",
      subject,
      reason,
      fixable: false,
      hint,
    });
  const update = status.update;
  if (update === null)
    findings.push({
      severity: "could-not-inspect",
      source: "follower",
      subject,
      reason: "update-state-unavailable",
      fixable: false,
      hint: "The host answered but reported no update state, so it is unknown whether it can install. Check it on that host with `t3 jones updates status`, then rerun.",
    });
  else if (!update.capability.download || !update.capability.install)
    block(
      update.capability.reason ?? "bootstrap-required",
      "This host cannot download and install builds itself, so it would refuse this one. Check why on that host with `t3 jones updates status` before installing.",
    );
  if (update?.phase === "blocked")
    block(
      update.outcome?.reason ?? "update-blocked",
      "The host's last update is blocked. Inspect it on that host (`t3 jones updates status`) and settle it before installing.",
    );
  if (update?.phase === "preparing" || update?.phase === "installing")
    block(
      "install-in-progress",
      "An install is running on this host; wait for it to commit or roll back.",
    );
  const operation = status.operation;
  if (operation !== null && BLOCKED_OPERATION.has(operation.phase))
    block(
      operation.reason ?? operation.phase,
      "The host's fleet update operation is held. Reconcile it on that host before installing; the doctor never changes a follower.",
    );
  if (operation !== null && IN_PROGRESS_OPERATION.has(operation.phase))
    block(
      `operation-${operation.phase}`,
      "A fleet update operation is still running on this host; let it settle before installing.",
    );
  const follower = status.follower;
  if (follower?.state === "prepare-blocked")
    block(
      follower.reason ?? "prepare-blocked",
      "Automatic following could not prepare the Laptop's build on this host; resolve its reason before installing.",
    );
  if (follower?.state === "activating" || follower?.state === "reconciling")
    block(
      `follower-${follower.state}`,
      "This follower is activating or reconciling a build right now; let it finish before installing.",
    );
  if (status.releasableDirectiveId !== undefined)
    findings.push({
      severity: "holds-cleanup-only",
      source: "follower",
      subject,
      reason: "releasable-plan-directive",
      fixable: false,
      hint: "A historical plan directive still holds automatic following here. It does not block this install; release it from the Laptop plan when it is no longer needed.",
    });
  if (update?.stagedAlreadyRunning === true)
    findings.push({
      severity: "holds-cleanup-only",
      source: "follower",
      subject,
      reason: "staged-build-already-running",
      fixable: false,
      hint: "The staged build is the one already running; its stage can be retired. It does not block this install.",
    });
  return findings;
}

const reachabilityHint: Readonly<Record<FleetReachability, string>> = {
  local: "",
  reachable: "",
  unreachable:
    "The host did not answer at its linked addresses. Check that it is on and reachable, then rerun.",
  timeout: "The host did not answer in time. Check its network and load, then rerun.",
  "auth-unavailable": `The host's update state needs a read credential this doctor does not have. ${READ_SCOPE_HINT}`,
  "identity-mismatch":
    "A different environment answers at this host's linked address, so no credential was sent. Relink the host.",
  "not-a-t3-server":
    "The address answered, but not as a Jones Code server this version understands.",
  "insecure-address":
    "The linked address is plain http outside loopback and Tailscale, so no credential is sent there. Relink with its https or Tailscale address.",
  "no-address":
    "No linked address is stored for this host. Link it (`t3 environment link`) so the doctor can reach it.",
};

export function classifyFollower(target: FollowerTarget, probe: FollowerProbe): FleetHostReport {
  if (probe.kind === "failed" || probe.kind === "descriptor-only") {
    const capability: FleetCapability = {
      status: "unknown",
      reason: "The host's update capability was not read.",
    };
    const findings: FleetFinding[] = [
      {
        severity: "could-not-inspect",
        source: "reachability",
        subject: target.label,
        reason: probe.reason,
        fixable: false,
        hint: reachabilityHint[probe.reachability],
      },
    ];
    const descriptor = probe.kind === "descriptor-only" ? probe.descriptor : undefined;
    return {
      label: target.label,
      role: "follower",
      environmentId: target.environmentId,
      reachability: probe.reachability,
      ...(descriptor === undefined
        ? {}
        : {
            serverVersion: descriptor.serverVersion,
            ...(descriptor.jonesSource === undefined
              ? {}
              : {
                  build: {
                    sourceSha: descriptor.jonesSource.sha,
                    sourceTree: descriptor.jonesSource.tree,
                  },
                }),
          }),
      capability,
      findings,
      warnings: [],
      verdict: hostVerdict(findings, capability),
    };
  }
  const { status, descriptor } = probe;
  const update = status.update;
  const enrolled = status.enrollment !== null;
  const role = enrolled || target.inPlan ? "follower" : "linked";
  const capability = followerCapability(status);
  // A linked machine that neither follows the Laptop nor is in the plan cannot hold this install.
  const findings = role === "linked" ? [] : statusFindings(target.label, status);
  const source = update?.installedSource ?? descriptor.jonesSource;
  const build: FleetBuild = {
    ...(update?.currentVersion === undefined ? {} : { version: update.currentVersion }),
    ...(source === undefined ? {} : { sourceSha: source.sha, sourceTree: source.tree }),
  };
  return {
    label: target.label,
    role,
    environmentId: target.environmentId,
    reachability: "reachable",
    serverVersion: descriptor.serverVersion,
    build,
    capability,
    enrolled,
    ...(status.follower === undefined ? {} : { followerState: status.follower.state }),
    ...(status.operation === null ? {} : { operationPhase: status.operation.phase }),
    ...(update === null ? {} : { updatePhase: update.phase }),
    findings,
    warnings: [],
    verdict: role === "linked" ? "GO" : hostVerdict(findings, capability),
  };
}

/**
 * Assembles the fleet report. Plan findings about a follower are reported on that follower's
 * row; a fence on a host that is not otherwise listed is reported on the Laptop.
 */
export function buildFleetReport(
  local: LocalEvidence,
  followers: ReadonlyArray<{ readonly target: FollowerTarget; readonly probe: FollowerProbe }>,
  linksFailure?: string,
): FleetReport {
  const plan = local.plan.kind === "document" ? planEvidence(local.plan.document) : undefined;
  const planSummary: FleetPlanSummary =
    plan?.summary ??
    (local.plan.kind === "absent"
      ? { status: "absent", unresolvedOperations: 0, unacknowledgedFences: 0 }
      : {
          status: "unreadable",
          unresolvedOperations: 0,
          unacknowledgedFences: 0,
          message: local.plan.kind === "document" ? "" : local.plan.message,
        });
  const followerReports = followers.map(({ target, probe }) => classifyFollower(target, probe));
  const listed = new Set(followerReports.map((report) => report.environmentId));
  const planFor = (environmentId: string | undefined) =>
    (plan?.findings ?? [])
      .filter((entry) =>
        environmentId === undefined
          ? entry.environmentId === undefined || !listed.has(entry.environmentId)
          : entry.environmentId === environmentId,
      )
      .map((entry) => entry.finding);
  const ownLocal = localFindings(local);
  const laptopFindings: FleetFinding[] = [...ownLocal.findings, ...planFor(undefined)];
  if (local.plan.kind === "unlocated" || local.plan.kind === "unreadable")
    laptopFindings.push({
      severity: "could-not-inspect",
      source: "plan",
      subject: "plan journal",
      reason: local.plan.message,
      fixable: false,
      hint: "Open plans, unresolved operations and archived fences are unknown until the plan journal can be read.",
    });
  if (linksFailure !== undefined)
    laptopFindings.push({
      severity: "could-not-inspect",
      source: "links",
      subject: "linked environments",
      reason: linksFailure,
      fixable: false,
      hint: "Followers that are only linked (not in the plan) could not be listed, so they were not inspected.",
    });
  const laptopCapability: FleetCapability = {
    status: "not-probed",
    reason: "The Laptop leads the fleet; its native install is inspected by the helper.",
  };
  const laptop: FleetHostReport = {
    label: local.label,
    role: "laptop",
    ...(local.environmentId === undefined ? {} : { environmentId: local.environmentId }),
    reachability: "local",
    ...(local.build === undefined ? {} : { build: local.build }),
    capability: laptopCapability,
    ...(ownLocal.storage === undefined ? {} : { storage: ownLocal.storage }),
    plan: planSummary,
    ...(ownLocal.attachedDmgs === undefined ? {} : { attachedDmgs: ownLocal.attachedDmgs }),
    findings: laptopFindings,
    warnings: ownLocal.warnings,
    verdict: hostVerdict(laptopFindings, laptopCapability),
  };
  const hosts = [
    laptop,
    ...followerReports.map((report) => {
      const extra = planFor(report.environmentId);
      if (extra.length === 0) return report;
      const findings = [...report.findings, ...extra];
      return { ...report, findings, verdict: hostVerdict(findings, report.capability) };
    }),
  ];
  const counted = hosts.filter((host) => host.role !== "linked");
  return {
    schema: 1,
    mode: "fleet",
    verdict: worst(counted.map((host) => host.verdict)),
    exitCode: fleetExitCode(counted.flatMap((host) => host.findings)),
    hosts,
  };
}

const short = (sha: string | undefined) => (sha === undefined ? "?" : sha.slice(0, 7));

function capabilityCell(host: FleetHostReport): string {
  switch (host.capability.status) {
    case "current":
      return "current (recoveryPolicy 1)";
    case "degraded-legacy-fallback":
      return "degraded-legacy-fallback";
    case "not-probed":
      return "leader";
    case "unknown":
      return "unknown";
  }
}

const SEVERITY_TITLES: ReadonlyArray<readonly [DoctorSeverity, string]> = [
  ["blocks-install", "Blocks install"],
  ["holds-cleanup-only", "Holds cleanup only"],
  ["could-not-inspect", "Could not inspect"],
];

const FLEET_RESULTS: Readonly<Record<number, string>> = {
  0: "nothing blocks an install on any host.",
  1: "only local fixable entries block; `t3 jones install doctor --fix` (without --fleet) settles them on the Laptop.",
  2: "an install is blocked. HOLD hosts need reconciliation on that host; the doctor never changes a follower.",
  3: "at least one host could not be inspected; do not treat the fleet as ready.",
};

export function formatFleetReport(report: FleetReport): string {
  const rows = report.hosts.map((host) => [
    host.role === "linked" ? `${host.label} (linked)` : host.label,
    host.verdict,
    host.reachability,
    host.build === undefined
      ? "?"
      : `${host.build.version ?? "?"} ${short(host.build.sourceSha)} tree ${short(host.build.sourceTree)}`,
    capabilityCell(host),
  ]);
  const header = ["Host", "Verdict", "Reachability", "Build", "Capability"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: ReadonlyArray<string>) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join("  ")
      .trimEnd();
  const lines = [
    `Fleet install preflight: ${report.verdict} (exit ${report.exitCode})`,
    line(header),
    ...rows.map(line),
  ];
  for (const host of report.hosts) {
    const details: string[] = [];
    if (host.capability.status === "degraded-legacy-fallback")
      details.push(
        `  Capability: degraded-legacy-fallback. ${host.capability.reason ?? ""}`.trimEnd(),
      );
    if (host.plan !== undefined)
      details.push(
        `  Plan: ${host.plan.status}${host.plan.planId === undefined ? "" : ` ${host.plan.planId.slice(0, 8)} -> ${host.plan.targetVersion ?? "?"} ${short(host.plan.targetSource)}`}; ${host.plan.unresolvedOperations} unresolved operation(s), ${host.plan.unacknowledgedFences} unacknowledged archived fence(s).`,
      );
    if (host.storage !== undefined)
      details.push(
        `  Storage: ${gib(host.storage.availableBytes)} free; live database ${gib(host.storage.liveDatabaseBytes)}; copy budget ${gib(host.storage.copyRequiredBytes)}, clone budget ${gib(host.storage.cloneRequiredBytes)}.`,
      );
    if (host.attachedDmgs !== undefined && host.attachedDmgs === 0)
      details.push("  Attached DMGs: none owned by Jones Code.");
    if (host.role === "linked") details.push("  Not enrolled as a follower and not in the plan.");
    for (const warning of host.warnings) details.push(`  Warning: ${warning}`);
    for (const [severity, title] of SEVERITY_TITLES) {
      const group = host.findings.filter((finding) => finding.severity === severity);
      if (group.length === 0) continue;
      details.push(`  ${title} (${severity}):`);
      for (const finding of group)
        details.push(
          `    ${finding.subject}: (${finding.reason})${finding.fixable ? ", fixable" : ""}`,
          `      next: ${finding.hint}`,
        );
    }
    if (details.length > 0) lines.push(`${host.label}:`, ...details);
  }
  const notes = [
    report.hosts.some((host) => host.verdict === "DEGRADED")
      ? "degraded hosts use their legacy recovery fallback"
      : undefined,
    report.hosts.some((host) => host.verdict === "CLEANUP-ONLY") ? "cleanup is held" : undefined,
  ].filter((note) => note !== undefined);
  lines.push(
    `Result: ${report.exitCode === 0 && notes.length > 0 ? `nothing blocks an install on any host; ${notes.join("; ")}.` : FLEET_RESULTS[report.exitCode]}`,
  );
  return lines.join("\n");
}

/** Native readers; tests replace them with synthetic evidence. */
export const FleetNativeReaders = Context.Reference<{
  readonly attachedImages: () => Promise<ReadonlyArray<AttachedImage> | undefined>;
  readonly availableBytes: (path: string) => Promise<number>;
}>("t3/jones/updates/installDoctorFleet/FleetNativeReaders", {
  defaultValue: () => ({
    attachedImages: readAttachedImages,
    availableBytes: async (path) => {
      const stat = await NodeFSP.statfs(path);
      return Number(stat.bavail) * Number(stat.bsize);
    },
  }),
});

export async function readStorage(
  databasePath: string,
  availableBytes: (path: string) => Promise<number>,
): Promise<StorageReading> {
  const directory = NodePath.dirname(databasePath);
  try {
    let bytes = 0;
    for (const file of [
      databasePath,
      `${databasePath}-wal`,
      `${databasePath}-shm`,
      ...RECOVERY_SETTINGS.map((name) => NodePath.join(directory, name)),
    ]) {
      const info = await NodeFSP.lstat(file).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined;
        throw cause;
      });
      if (info?.isFile() === true) bytes += info.size;
    }
    return {
      kind: "read",
      availableBytes: await availableBytes(directory),
      liveDatabaseBytes: bytes,
    };
  } catch (cause) {
    return {
      kind: "unavailable",
      reason: `storage-unreadable (${(cause as NodeJS.ErrnoException).code ?? "error"})`,
    };
  }
}

export type LinkedEnvironmentsReading =
  | {
      readonly kind: "links";
      readonly links: ReadonlyArray<{
        readonly environmentId: string;
        readonly label: string;
        readonly urls: ReadonlyArray<string>;
      }>;
    }
  | { readonly kind: "unreadable"; readonly reason: string };

/**
 * The linked environments stored in this base directory's database, opened read-only. Only the
 * address and label are read: the link's token is an MCP credential that peers refuse on HTTP
 * routes, so it is never loaded.
 */
export function readLinkedEnvironments(databasePath: string): LinkedEnvironmentsReading {
  // No database yet means no links; one that exists but cannot be opened is not "no links".
  if (!NodeFS.existsSync(databasePath)) return { kind: "links", links: [] };
  let database: NodeSqlite.DatabaseSync;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return { kind: "unreadable", reason: "linked-environments-unreadable" };
  }
  try {
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(PEER_LINKS_TABLE);
    if (table === undefined) return { kind: "links", links: [] };
    const rows = database
      .prepare(`SELECT environment_id, label, urls_json FROM ${PEER_LINKS_TABLE} ORDER BY label`)
      .all() as unknown as ReadonlyArray<{
      readonly environment_id: string;
      readonly label: string;
      readonly urls_json: string;
    }>;
    return {
      kind: "links",
      links: rows.map((row) => {
        let urls: unknown;
        try {
          urls = JSON.parse(row.urls_json);
        } catch {
          urls = [];
        }
        return {
          environmentId: row.environment_id,
          label: row.label,
          urls: Array.isArray(urls) ? urls.filter((url) => typeof url === "string") : [],
        };
      }),
    };
  } catch {
    return { kind: "unreadable", reason: "linked-environments-unreadable" };
  } finally {
    database.close();
  }
}

/** Plan devices and linked environments, one target per environment. */
export function followerTargets(
  planDevices: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>,
  links: ReadonlyArray<{
    readonly environmentId: string;
    readonly label: string;
    readonly urls: ReadonlyArray<string>;
  }>,
  laptopEnvironmentId: string | undefined,
): ReadonlyArray<FollowerTarget> {
  const targets = new Map<string, FollowerTarget>();
  for (const device of planDevices)
    targets.set(device.environmentId, { ...device, urls: [], inPlan: true });
  for (const link of links) {
    const planned = targets.get(link.environmentId);
    targets.set(link.environmentId, {
      environmentId: link.environmentId,
      label: planned?.label ?? link.label,
      urls: link.urls,
      inPlan: planned !== undefined,
    });
  }
  if (laptopEnvironmentId !== undefined) targets.delete(laptopEnvironmentId);
  return [...targets.values()];
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class FleetCredentialsError extends Error {}

/**
 * An owner-only JSON object mapping environment IDs to read-scope bearer tokens. Tokens stay in
 * memory, are sent only to the host that proved that environment ID, and are never printed.
 */
export async function readFleetCredentials(file: string): Promise<ReadonlyMap<string, string>> {
  let value: unknown;
  try {
    value = await readPrivateJson(file, MAX_CREDENTIALS_BYTES);
  } catch {
    throw new FleetCredentialsError(
      "--fleet-credentials must be an owner-only (0600) JSON file of at most 64 KiB.",
    );
  }
  if (value === null) throw new FleetCredentialsError("--fleet-credentials does not exist.");
  if (typeof value !== "object" || Array.isArray(value))
    throw new FleetCredentialsError(
      '--fleet-credentials must be a JSON object such as {"<environment-id>": "<token>"}.',
    );
  const tokens = new Map<string, string>();
  for (const [environmentId, token] of Object.entries(value as Record<string, unknown>)) {
    if (typeof token !== "string" || token.trim() === "" || token.length > 8192)
      throw new FleetCredentialsError("Every --fleet-credentials value must be a token string.");
    tokens.set(environmentId, token.trim());
  }
  return tokens;
}

const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);

/** A credential travels only over https, loopback or Tailscale, as linking requires. */
function checkedOrigin(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:"))
    return undefined;
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  )
    return undefined;
  return parsed.origin;
}

const failureReachability = (error: unknown): FleetReachability =>
  Cause.isTimeoutError(error) ? "timeout" : "unreachable";

/**
 * Probes one follower with GETs only: its public descriptor first, and only when that proves the
 * expected environment ID, its fleet status with the read credential. Redirects are never
 * followed (the caller's HTTP client sets `redirect: "manual"`).
 */
export const probeFollower = Effect.fn("InstallDoctorFleet.probeFollower")(function* (
  target: FollowerTarget,
  token: string | undefined,
  options?: { readonly timeout?: Duration.Input },
) {
  const client = yield* HttpClient.HttpClient;
  if (target.urls.length === 0)
    return {
      kind: "failed",
      reachability: "no-address",
      reason: "no-linked-address",
    } as FollowerProbe;
  let last: FollowerProbe = {
    kind: "failed",
    reachability: "unreachable",
    reason: "unreachable",
  };
  for (const url of target.urls) {
    const origin = checkedOrigin(url);
    if (origin === undefined) {
      last = { kind: "failed", reachability: "insecure-address", reason: "insecure-address" };
      continue;
    }
    const timeout = options?.timeout ?? probeTimeout(origin);
    const described = yield* client
      .execute(HttpClientRequest.get(`${origin}${DESCRIPTOR_PATH}`))
      .pipe(Effect.timeout(timeout), Effect.result);
    if (described._tag === "Failure") {
      const reachability = failureReachability(described.failure);
      last = { kind: "failed", reachability, reason: reachability };
      continue;
    }
    const descriptor = yield* HttpClientResponse.filterStatusOk(described.success).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.timeout(timeout),
      Effect.option,
    );
    if (descriptor._tag === "None") {
      last = { kind: "failed", reachability: "not-a-t3-server", reason: "not-a-t3-server" };
      continue;
    }
    if (descriptor.value.environmentId !== target.environmentId) {
      last = { kind: "failed", reachability: "identity-mismatch", reason: "identity-mismatch" };
      continue;
    }
    if (token === undefined)
      return {
        kind: "descriptor-only",
        origin,
        descriptor: descriptor.value,
        reachability: "auth-unavailable",
        reason: "auth-unavailable (no read credential for this host)",
      } as FollowerProbe;
    const answered = yield* client
      .execute(
        HttpClientRequest.get(`${origin}${FLEET_UPDATES_HTTP_BASE}`).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(Effect.timeout(timeout), Effect.result);
    if (answered._tag === "Failure") {
      const reachability = failureReachability(answered.failure);
      return {
        kind: "descriptor-only",
        origin,
        descriptor: descriptor.value,
        reachability,
        reason: `${reachability} (fleet status)`,
      } as FollowerProbe;
    }
    const code = answered.success.status;
    if (code === 401 || code === 403)
      return {
        kind: "descriptor-only",
        origin,
        descriptor: descriptor.value,
        reachability: "auth-unavailable",
        reason: `auth-unavailable (the host refused the read credential: HTTP ${code})`,
      } as FollowerProbe;
    const status = yield* HttpClientResponse.filterStatusOk(answered.success).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(FleetHostStatus)),
      Effect.timeout(timeout),
      Effect.option,
    );
    if (status._tag === "None" || status.value.environmentId !== target.environmentId)
      return {
        kind: "descriptor-only",
        origin,
        descriptor: descriptor.value,
        reachability: "not-a-t3-server",
        reason:
          status._tag === "None"
            ? `fleet-status-unreadable (HTTP ${code})`
            : "identity-mismatch (fleet status)",
      } as FollowerProbe;
    return {
      kind: "status",
      origin,
      descriptor: descriptor.value,
      status: status.value,
    } as FollowerProbe;
  }
  return last;
});

export interface FixtureContext {
  /** Values that must never appear in a fixture: tokens, home directories, user names. */
  readonly secrets: ReadonlyArray<string>;
  readonly homes: ReadonlyArray<string>;
  readonly usernames: ReadonlyArray<string>;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class FixtureLeakError extends Error {}

/** Free text from hosts can carry thread or message text, paths or credentials; it is dropped. */
const DROPPED_KEYS = new Set([
  "message",
  "cause",
  "diagnostic",
  "detail",
  "label",
  "urls",
  "url",
  "origin",
  "token",
  "authorization",
  "cookie",
  "headers",
  "path",
  "databasePath",
  "appPath",
  "executablePath",
  "profile",
  "home",
]);

const SYNTHETIC_WORDS = new Set(["host", "env", "laptop", "mini", "test", "vps", "follower"]);

function syntheticLabels(report: FleetReport): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  let other = 0;
  for (const host of report.hosts) {
    const key = host.environmentId ?? host.label;
    const known =
      host.role === "laptop"
        ? "laptop"
        : (["mini", "test", "vps"].find((name) => host.label.toLowerCase().includes(name)) ??
          `follower-${++other}`);
    let name = `host-${known}`;
    for (let suffix = 2; used.has(name); suffix++) name = `host-${known}-${suffix}`;
    used.add(name);
    names.set(key, name);
  }
  return names;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SCRUBBERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "<url>"],
  [/\bBearer\s+[^\s"']+/gi, "Bearer <redacted>"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>"],
  [/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{0,4}\b/gi, "<ip>"],
  [/\b[\w-]+(?:\.[\w-]+)*\.(?:ts\.net|local|lan|internal|home\.arpa)\b/gi, "<host>"],
  [/(?:\/Users|\/home)\/[^/\s"']+/g, "<home>"],
  [/\/(?:private\/)?var\/folders\/[^\s"']+/g, "<tmp>"],
  [/\/root\b/g, "<home>"],
];

/**
 * A secret-free snapshot of observed host shapes for fleet rehearsal tests. Hosts become
 * `host-laptop`, `host-mini` and so on; free text, addresses, paths and credentials are removed.
 * The written JSON is checked against every known sensitive value and refused if one survives.
 */
export function sanitizeFleetFixture(
  report: FleetReport,
  observations: FleetObservations,
  context: FixtureContext,
): unknown {
  const labels = syntheticLabels(report);
  const literals: Array<readonly [string, string]> = [];
  for (const host of report.hosts) {
    const name = labels.get(host.environmentId ?? host.label)!;
    if (host.environmentId !== undefined) literals.push([host.environmentId, `env-${name}`]);
    if (host.role !== "laptop" && host.label.length >= 2) literals.push([host.label, name]);
  }
  const uuids = new Map<string, string>();
  const uuidFor = (value: string) => {
    const key = value.toLowerCase();
    let mapped = uuids.get(key);
    if (mapped === undefined) {
      mapped = `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, "0")}`;
      uuids.set(key, mapped);
    }
    return mapped;
  };
  const secrets = [...context.secrets, ...context.homes].filter((value) => value.length >= 4);
  // A user name that is also a word of the synthetic labels identifies no one and cannot be removed.
  const usernames = context.usernames.filter(
    (value) => value.length >= 3 && !SYNTHETIC_WORDS.has(value.toLowerCase()),
  );
  const scrub = (text: string): string => {
    let value = text;
    for (const secret of secrets.toSorted((left, right) => right.length - left.length))
      value = value.split(secret).join("<redacted>");
    for (const [pattern, replacement] of SCRUBBERS) value = value.replace(pattern, replacement);
    for (const [literal, replacement] of literals.toSorted(
      (left, right) => right[0].length - left[0].length,
    ))
      value = value.split(literal).join(replacement);
    for (const username of usernames)
      value = value.replace(new RegExp(`\\b${escape(username)}\\b`, "gi"), "<user>");
    return value.replace(UUID, uuidFor);
  };
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !DROPPED_KEYS.has(key))
          .map(([key, entry]) => [key, clean(entry)]),
      );
    return value;
  };
  const fixture = {
    schema: 1,
    kind: "jones-install-fleet-fixture",
    sanitized: true,
    verdict: report.verdict,
    exitCode: report.exitCode,
    hosts: report.hosts.map((host) => {
      const name = labels.get(host.environmentId ?? host.label)!;
      const observed =
        host.environmentId === undefined
          ? undefined
          : observations.followers.get(host.environmentId);
      return {
        host: name,
        role: host.role,
        ...(host.environmentId === undefined ? {} : { environmentId: `env-${name}` }),
        verdict: host.verdict,
        reachability: host.reachability,
        ...(host.serverVersion === undefined ? {} : { serverVersion: scrub(host.serverVersion) }),
        ...(host.build === undefined ? {} : { build: clean(host.build) }),
        capability: clean(host.capability),
        ...(host.enrolled === undefined ? {} : { enrolled: host.enrolled }),
        ...(host.followerState === undefined ? {} : { followerState: host.followerState }),
        ...(host.operationPhase === undefined ? {} : { operationPhase: host.operationPhase }),
        ...(host.updatePhase === undefined ? {} : { updatePhase: host.updatePhase }),
        ...(host.storage === undefined ? {} : { storage: host.storage }),
        ...(host.plan === undefined ? {} : { plan: clean(host.plan) }),
        ...(host.attachedDmgs === undefined ? {} : { attachedDmgs: host.attachedDmgs }),
        findings: host.findings.map((finding) => ({
          severity: finding.severity,
          source: finding.source,
          subject: scrub(finding.subject),
          reason: scrub(finding.reason),
          fixable: finding.fixable,
        })),
        warningCount: host.warnings.length,
        ...(host.role === "laptop" && observations.local !== undefined
          ? {
              observed: {
                transactions: observations.local.transactions.map((entry) =>
                  clean(
                    Object.fromEntries(
                      Object.entries(entry).filter(([key]) => key !== "transactionId"),
                    ),
                  ),
                ),
                ...(observations.local.retention === undefined
                  ? {}
                  : { retention: clean(observations.local.retention) }),
              },
            }
          : {}),
        ...(observed === undefined
          ? {}
          : {
              observed: {
                ...(observed.descriptor === undefined
                  ? {}
                  : {
                      descriptor: clean({
                        environmentId: observed.descriptor.environmentId,
                        platform: observed.descriptor.platform,
                        serverVersion: observed.descriptor.serverVersion,
                        jonesSource: observed.descriptor.jonesSource,
                        capabilities: observed.descriptor.capabilities,
                      }),
                    }),
                ...(observed.status === undefined ? {} : { status: clean(observed.status) }),
              },
            }),
      };
    }),
  };
  const text = JSON.stringify(fixture);
  const sensitive = [
    ...secrets,
    ...usernames.map((value) => value.toLowerCase()),
    ...report.hosts.flatMap((host) =>
      host.role === "laptop"
        ? []
        : [host.environmentId, host.label].filter((value) => value !== undefined),
    ),
  ].filter((value) => value.length >= 3);
  const lower = text.toLowerCase();
  const leaked = sensitive.find((value) =>
    usernames.some((name) => name.toLowerCase() === value)
      ? new RegExp(`\\b${escape(value)}\\b`).test(lower)
      : text.includes(value),
  );
  if (leaked !== undefined)
    throw new FixtureLeakError(
      "A sensitive value survived sanitization; the fixture was not written.",
    );
  return fixture;
}
