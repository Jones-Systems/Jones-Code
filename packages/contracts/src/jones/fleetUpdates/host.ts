import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "../../baseSchemas.ts";
import { JonesUpdateState } from "../jonesUpdates.ts";

export const FleetOperationId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
export const FleetSourceSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
export const FleetLeaderReportRevision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/** Enrollment authorizes only the already-qualified service in this environment. */
export const FleetEnrollment = Schema.Struct({
  enrollmentId: FleetOperationId,
  environmentId: EnvironmentId,
  enabled: Schema.Boolean,
  continueRunningThreads: Schema.Boolean,
});
export type FleetEnrollment = typeof FleetEnrollment.Type;
export const FleetEnrollmentInput = Schema.Struct({
  enrollment: FleetEnrollment,
  expectedEnrollmentId: Schema.NullOr(FleetOperationId),
});
export type FleetEnrollmentInput = typeof FleetEnrollmentInput.Type;

export const FleetStageInput = Schema.Struct({
  operationId: FleetOperationId,
  enrollmentId: FleetOperationId,
  environmentId: EnvironmentId,
  targetSource: FleetSourceSha,
  expectedInstalledSource: FleetSourceSha,
});
export type FleetStageInput = typeof FleetStageInput.Type;
export const FleetRetireInput = FleetStageInput;
export type FleetRetireInput = FleetStageInput;
export const FleetActivateInput = Schema.Struct({
  operationId: FleetOperationId,
  enrollmentId: FleetOperationId,
  environmentId: EnvironmentId,
});
export type FleetActivateInput = typeof FleetActivateInput.Type;

export const FleetHostOperation = Schema.Struct({
  input: FleetStageInput,
  phase: Schema.Literals([
    "staging",
    "stage-blocked",
    "staged",
    "dispatching",
    "install-blocked",
    "reconciling",
    "pending",
    "current",
    "committed",
    "rolled-back",
    "blocked",
    "superseded",
  ]),
  continueRunningThreads: Schema.Boolean,
  currentVersion: TrimmedNonEmptyString,
  stagedHandle: Schema.optionalKey(TrimmedNonEmptyString),
  updateId: Schema.optionalKey(TrimmedNonEmptyString),
  /** The host verified that this install is safe to retry with the same operation ID. */
  dispatchNotAccepted: Schema.optionalKey(Schema.Literal(true)),
  reason: Schema.optionalKey(Schema.String),
});
export type FleetHostOperation = typeof FleetHostOperation.Type;
/**
 * The laptop's committed source, published to a host enrolled to follow it. The laptop sends the
 * provenance of its native active install; the host stages it only when the repository's record of
 * that commit has the same tree.
 */
export const FleetLeaderInput = Schema.Struct({
  enrollmentId: FleetOperationId,
  environmentId: EnvironmentId,
  repository: Schema.Literal("Jones-Systems/Jones-Code"),
  committedSource: FleetSourceSha,
  committedTree: FleetSourceSha,
  /** The latest report observed by the laptop, or null if none exists for the enrollment. */
  expectedLeaderRevision: Schema.optionalKey(Schema.NullOr(FleetLeaderReportRevision)),
});
export type FleetLeaderInput = typeof FleetLeaderInput.Type;

export const FleetPlanDirective = Schema.Struct({
  directiveId: FleetOperationId,
  targetSource: FleetSourceSha,
  targetTree: FleetSourceSha,
  mode: Schema.Literal("manual-review"),
  issuedAt: Schema.String,
});
export type FleetPlanDirective = typeof FleetPlanDirective.Type;

export const FleetPlanDirectiveInput = Schema.Struct({
  directiveId: FleetOperationId,
  enrollmentId: FleetOperationId,
  environmentId: EnvironmentId,
  repository: Schema.Literal("Jones-Systems/Jones-Code"),
  targetSource: FleetSourceSha,
  targetTree: FleetSourceSha,
  expectedDirectiveId: Schema.NullOr(FleetOperationId),
});
export type FleetPlanDirectiveInput = typeof FleetPlanDirectiveInput.Type;

export const FleetReleasePlanDirectiveInput = FleetPlanDirectiveInput;
export type FleetReleasePlanDirectiveInput = typeof FleetReleasePlanDirectiveInput.Type;

const directiveFenceBinding = { protocol: Schema.Literal(1), input: FleetPlanDirectiveInput };
export const FleetPlanDirectiveFenceEvidence = Schema.Union([
  Schema.Struct({
    ...directiveFenceBinding,
    outcome: Schema.Literal("applied"),
    directive: FleetPlanDirective,
  }),
  Schema.Struct({
    ...directiveFenceBinding,
    outcome: Schema.Literals(["fenced", "superseded"]),
  }),
]);
export type FleetPlanDirectiveFenceEvidence = typeof FleetPlanDirectiveFenceEvidence.Type;

/** Work that a restart would cut or lose, so an automatic activation waits for it. */
export const FleetFollowerBlocker = Schema.Struct({
  kind: Schema.Literals([
    "terminal",
    "run",
    "queued-run",
    "process-effect",
    "background-task",
    "approval",
    "tool-call",
    "unknown",
  ]),
  count: Schema.Number,
});
export type FleetFollowerBlocker = typeof FleetFollowerBlocker.Type;

/**
 * Without a plan directive, a following host prepares and activates the laptop's committed source
 * itself. Activation waits for a quiet window: no recent input from any client and no work a
 * restart would cut. A plan directive holds automatic following for its target. Older hosts omit
 * this and use laptop campaigns.
 */
export const FleetFollowerStatus = Schema.Struct({
  protocol: Schema.Literal(1),
  leaderSource: Schema.NullOr(FleetSourceSha),
  leaderPublishedAt: Schema.optionalKey(Schema.String),
  /** Omitted by older hosts. An unordered receipt can be upgraded by republishing it. */
  leaderReport: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ revision: FleetLeaderReportRevision, ordered: Schema.Boolean })),
  ),
  state: Schema.Literals([
    "unavailable",
    "waiting-for-leader",
    "current",
    "preparing",
    "prepare-blocked",
    "waiting-for-quiet",
    "activating",
    "reconciling",
  ]),
  reason: Schema.optionalKey(Schema.String),
  quiet: Schema.optionalKey(
    Schema.Struct({
      inputIdleMs: Schema.Number,
      requiredInputIdleMs: Schema.Number,
      blockers: Schema.Array(FleetFollowerBlocker),
      evaluatedAt: Schema.String,
    }),
  ),
  /** The earliest time the next automatic activation may start. */
  notBefore: Schema.optionalKey(Schema.String),
  operationId: Schema.optionalKey(FleetOperationId),
  planDirective: Schema.optionalKey(FleetPlanDirective),
  /** The Laptop source this host is proven newer than, so it waits. Omitted by older hosts. */
  newerThanSource: Schema.optionalKey(FleetSourceSha),
});
export type FleetFollowerStatus = typeof FleetFollowerStatus.Type;

export const FleetHostStatus = Schema.Struct({
  operationProtocol: Schema.NullOr(Schema.Literal(1)),
  planDirectiveProtocol: Schema.optionalKey(Schema.Literal(1)),
  releasePlanDirective: Schema.optionalKey(Schema.Literal(1)),
  fencePlanDirective: Schema.optionalKey(Schema.Literal(1)),
  fenceHistoricalPlanDirective: Schema.optionalKey(Schema.Literal(1)),
  directiveFence: Schema.optionalKey(FleetPlanDirectiveFenceEvidence),
  releasableDirectiveId: Schema.optionalKey(FleetOperationId),
  releasedDirectiveId: Schema.optionalKey(FleetOperationId),
  environmentId: EnvironmentId,
  enrollment: Schema.NullOr(FleetEnrollment),
  operation: Schema.NullOr(FleetHostOperation),
  update: Schema.NullOr(JonesUpdateState),
  follower: Schema.optionalKey(FleetFollowerStatus),
});
export type FleetHostStatus = typeof FleetHostStatus.Type;

export class FleetHostError extends Schema.TaggedError<FleetHostError>()("FleetHostError", {
  reason: Schema.Literals(["binding", "not-enrolled", "bootstrap-required", "conflict", "storage"]),
  message: Schema.String,
}) {}
export const FLEET_UPDATES_HTTP_BASE = "/api/jones-fleet-updates";
