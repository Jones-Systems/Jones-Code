import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { EnvironmentId } from "../baseSchemas.ts";
import { FleetFollowerStatus, FleetHostOperation, FleetHostStatus } from "./fleetUpdates/host.ts";
import {
  JonesInstallPlan,
  JonesInstallPlanDevice,
  JonesInstallPlanHostOperation,
  JonesInstallPlanLaptop,
  JonesInstallPlanLaptopOperation,
} from "./installPlan.ts";
import { JonesOperationId, JonesOperationReceipt, JonesSourceSha } from "./jonesOperations.ts";
import { JonesUpdateState } from "./jonesUpdates.ts";
import { UnattendedUpdatesStatus } from "./unattendedUpdates.ts";

export const INSTALL_STATUS_TOOL = "t3_install_status";

export const InstallDiagnosticsQueryFields = {
  device: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  operationId: Schema.optionalKey(JonesOperationId),
  planId: Schema.optionalKey(JonesOperationId),
};
export const InstallDiagnosticsInput = Schema.Struct({
  ...InstallDiagnosticsQueryFields,
  includePlan: Schema.optionalKey(Schema.Boolean),
  peerEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type InstallDiagnosticsInput = typeof InstallDiagnosticsInput.Type;

const receipt = JonesOperationReceipt.fields;
export const JonesDiagnosticOperation = Schema.Struct({
  ...Struct.pick(receipt, [
    "protocol",
    "operationId",
    "environmentId",
    "expectedInstalledSource",
    "correlation",
    "admission",
    "phase",
    "acceptedAt",
    "updatedAt",
    "jobId",
    "stageRetiredAt",
    "updateId",
    "outcome",
    "recovery",
    "stop",
    "code",
    "message",
  ]),
  action: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("download-exact"), targetSource: JonesSourceSha }),
    Schema.Struct({
      kind: Schema.Literal("download"),
      sourceSha: JonesSourceSha,
      artifactId: Schema.Number,
    }),
    Schema.Struct({
      kind: Schema.Literal("install"),
      targetSource: JonesSourceSha,
      currentVersion: Schema.String,
    }),
  ]),
  staged: Schema.optionalKey(
    Schema.Struct({
      sourceSha: JonesSourceSha,
      sourceTree: JonesSourceSha,
      artifactId: Schema.Number,
      createdByOperation: Schema.optionalKey(Schema.Literal(true)),
      version: Schema.optionalKey(Schema.String),
    }),
  ),
});

const state = JonesUpdateState.fields;
const installedSource = state.installedSource;
export const JonesDiagnosticUpdateState = Schema.Struct({
  ...Struct.pick(state, [
    "source",
    "channel",
    "phase",
    "revision",
    "capability",
    "checkClassification",
    "provenance",
    "alternativeCandidate",
    "message",
    "checkedAt",
    "environmentId",
    "currentVersion",
    "currentBuildStartedAt",
    "installedSource",
    "updateId",
    "settlement",
    "settlementRefusal",
    "launcherVersion",
    "childVersion",
    "launcherSettlement",
    "launcherRefresh",
    "launcherRefreshReason",
    "outcome",
    "recovery",
    "migrationPlan",
    "policy",
    "progress",
    "progressHistory",
    "lastCheck",
    "stagedAlreadyRunning",
  ]),
  operation: Schema.optionalKey(JonesDiagnosticOperation),
});

export const JonesDiagnosticFleet = Schema.Struct({
  ...Struct.pick(FleetHostStatus.fields, [
    "operationProtocol",
    "planDirectiveProtocol",
    "releasePlanDirective",
    "fencePlanDirective",
    "fenceHistoricalPlanDirective",
    "releasableDirectiveId",
    "releasedDirectiveId",
    "environmentId",
    "enrollment",
  ]),
  operation: Schema.NullOr(
    FleetHostOperation.mapFields(
      Struct.pick([
        "input",
        "phase",
        "currentVersion",
        "updateId",
        "dispatchNotAccepted",
        "reason",
      ]),
    ),
  ),
  follower: Schema.optionalKey(
    FleetFollowerStatus.mapFields(
      Struct.pick([
        "protocol",
        "leaderSource",
        "leaderPublishedAt",
        "leaderReport",
        "state",
        "reason",
        "quiet",
        "notBefore",
        "operationId",
        "planDirective",
        "newerThanSource",
      ]),
    ),
  ),
});

const PlanHostOperation = Schema.Struct({
  ...Struct.pick(JonesInstallPlanHostOperation.fields, [
    "operationId",
    "step",
    "lease",
    "stop",
    "fence",
    "directive",
    "directiveFence",
    "unsupportedReceiptVerified",
  ]),
  receipt: Schema.optionalKey(JonesDiagnosticOperation),
});
const PlanLaptopOperation = JonesInstallPlanLaptopOperation.mapFields(
  Struct.pick(["operationId", "step", "requestedAt", "of", "worker", "result"]),
);
const PlanDevice = Schema.Struct({
  ...Struct.pick(JonesInstallPlanDevice.fields, [
    "environmentId",
    "label",
    "route",
    "enrollmentId",
    "membership",
    "addedAt",
    "removedAt",
    "abandoning",
    "archivedOperationCount",
    "ended",
    "verifiedElsewhere",
  ]),
  operations: Schema.Array(PlanHostOperation).check(Schema.isMaxLength(16)),
});
const PlanLaptop = Schema.Struct({
  ...Struct.pick(JonesInstallPlanLaptop.fields, ["environmentId", "gateClosed", "gatePause"]),
  gate: Schema.optionalKey(
    Schema.Struct({
      openedAt: Schema.String,
      basis: Schema.Literals(["plan-install", "prior-verified"]),
      activeSource: JonesSourceSha,
      activeTree: JonesSourceSha,
    }),
  ),
  stageAbandonment: Schema.optionalKey(
    Schema.Struct({
      operationId: JonesOperationId,
      status: Schema.Literals(["pending", "retired", "unconfirmed"]),
    }),
  ),
  operations: Schema.Array(PlanLaptopOperation).check(Schema.isMaxLength(16)),
});
export const JonesDiagnosticPlan = Schema.Struct({
  ...Struct.pick(JonesInstallPlan.fields, [
    "schema",
    "planId",
    "revision",
    "createdAt",
    "origin",
    "hostOnly",
    "target",
    "from",
    "dismissedAt",
    "cancelled",
    "cancelledFromRevision",
    "supersededAt",
  ]),
  manualClosure: Schema.optionalKey(
    Schema.Struct({
      laptop: Schema.Struct({
        version: Schema.String,
        sourceSha: JonesSourceSha,
        sourceTree: JonesSourceSha,
      }),
      devices: Schema.Array(
        Schema.Struct({
          environmentId: EnvironmentId,
          observedAt: Schema.Int,
          kind: Schema.Literals(["running", "unverified"]),
          build: Schema.optionalKey(
            Schema.Struct({
              version: Schema.String,
              source: Schema.optionalKey(
                Schema.Struct({ sha: JonesSourceSha, tree: JonesSourceSha }),
              ),
            }),
          ),
          directive: Schema.optionalKey(
            Schema.Struct({ directiveId: JonesOperationId, targetSource: JonesSourceSha }),
          ),
        }),
      ).check(Schema.isMaxLength(16)),
    }),
  ),
  laptop: PlanLaptop,
  devices: Schema.Array(PlanDevice).check(Schema.isMaxLength(16)),
});

const DmgDevice = Schema.String.check(Schema.isPattern(/^\/dev\/disk[0-9]+$/));
const PositivePid = Schema.Int.check(Schema.isGreaterThan(1));
const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const JonesPreparationJobDiagnostic = Schema.Struct({
  jobId: JonesOperationId,
  kind: Schema.optionalKey(Schema.Literals(["stage", "verify", "verify-runtime", "sweep"])),
  protocol: Schema.optionalKey(Schema.Literal(1)),
  deadlineMs: Schema.optionalKey(Schema.Number),
  processGroup: Schema.optionalKey(Schema.Boolean),
  host: Schema.optionalKey(Schema.Struct({ platform: Schema.String, architecture: Schema.String })),
  activeVersion: Schema.optionalKey(Schema.String),
  requestPresent: Schema.Boolean,
  result: Schema.optionalKey(
    Schema.Struct({
      ok: Schema.Boolean,
      outcomeKind: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
      error: Schema.optionalKey(
        Schema.Struct({
          name: Schema.String,
          reason: Schema.optionalKey(Schema.String),
          message: Schema.String.check(Schema.isMaxLength(240)),
        }),
      ),
    }),
  ),
  lifecycle: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["spawning", "started", "released", "not-started"]),
      worker: Schema.optionalKey(
        Schema.Struct({
          pid: PositivePid,
          processGroup: PositivePid,
          alive: Schema.NullOr(Schema.Boolean),
        }),
      ),
    }),
  ),
  effects: Schema.optionalKey(
    Schema.Struct({
      phase: Schema.Literals(["transfer", "native-effects", "clean"]),
      device: Schema.optionalKey(DmgDevice),
    }),
  ),
  recovery: Schema.optionalKey(
    Schema.Struct({
      disposition: Schema.Literal("native-effects-disjoint"),
      planSha256: Sha256,
      proofSha256: Sha256,
      releasedSha256: Sha256,
      orphanedAttachment: Schema.optionalKey(
        Schema.Struct({ device: DmgDevice, entityCount: Schema.Int }),
      ),
    }),
  ),
});
export type JonesPreparationJobDiagnostic = typeof JonesPreparationJobDiagnostic.Type;

const DeviceMatch = Schema.Struct({ environmentId: EnvironmentId, label: Schema.String });
const LocalDiagnostics = Schema.Struct({
  schema: Schema.Literal(1),
  capturedAt: Schema.String,
  source: Schema.Literals(["live", "disk_fallback", "unavailable"]),
  warnings: Schema.Array(Schema.String),
  host: Schema.Struct({
    environmentId: Schema.optionalKey(EnvironmentId),
    label: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(Schema.String),
    installedSource,
    platform: Schema.String,
    architecture: Schema.String,
  }),
  updateState: Schema.NullOr(JonesDiagnosticUpdateState),
  progress: state.progress,
  progressHistory: state.progressHistory,
  fleet: Schema.NullOr(JonesDiagnosticFleet),
  operations: Schema.Array(JonesDiagnosticOperation).check(Schema.isMaxLength(10)),
  preparationJobs: Schema.Array(JonesPreparationJobDiagnostic).check(Schema.isMaxLength(5)),
  installPlan: Schema.optionalKey(
    Schema.Struct({
      source: Schema.Literals(["desktop_ipc", "disk_fallback", "unavailable"]),
      error: Schema.optionalKey(Schema.String),
      current: Schema.optionalKey(JonesDiagnosticPlan),
      last: Schema.optionalKey(JonesDiagnosticPlan),
      matchedDevice: Schema.optionalKey(DeviceMatch),
      matchedDevices: Schema.optionalKey(Schema.Array(DeviceMatch)),
    }),
  ),
  linkedEnvironments: Schema.optionalKey(Schema.Array(DeviceMatch)),
  unattendedUpdates: Schema.optionalKey(UnattendedUpdatesStatus),
});
export const JonesInstallDiagnosticsReport = Schema.Struct({
  ...LocalDiagnostics.fields,
  peerDiagnostics: Schema.optionalKey(
    Schema.Struct({
      targetEnvironmentId: EnvironmentId,
      targetLabel: Schema.optionalKey(Schema.String),
      status: Schema.Literals([
        "ok",
        "unavailable",
        "unsupported_peer",
        "unreachable",
        "unlinked",
        "fenced",
      ]),
      error: Schema.optionalKey(Schema.String),
      report: Schema.optionalKey(LocalDiagnostics),
    }),
  ),
});
export type JonesInstallDiagnosticsReport = typeof JonesInstallDiagnosticsReport.Type;

/** Use only for already-allowlisted diagnostic fields. Free text can contain transport errors. */
export function safeInstallDiagnosticText(value: string): string {
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
  if (
    /(?:\b(?:(?:proxy[-_ ]?)?authorization|bearer|basic authentication|oauth(?:[-_ ]?token)?|cookie|(?:recovery|access|refresh|id|session|bearer)[-_ ]?token|staged[-_ ]?handle|client[-_ ]?secret|password|credential|api[-_ ]?key|signature)["']?\s*[:=]|\bBearer\s+\S|\b(?:gh[pousr]_|github_pat_|sk-|eyJ[A-Za-z0-9_-]+\.)[A-Za-z0-9_-]+|\b(?:https?|file|s3):\/\/)/iu.test(
      text,
    )
  )
    return "[redacted]";
  if (/(?:^|[\s"'(=:,[])(?!\/dev\/disk\d+(?:$|[\s"')\]},;:]))(?:~?\/|[A-Z]:\\)/iu.test(text))
    return "[host path omitted]";
  return text;
}

function diagnosticFields(value: unknown, sanitize: boolean): unknown {
  if (typeof value === "string") return sanitize ? safeInstallDiagnosticText(value) : value;
  if (Array.isArray(value)) return value.map((field) => diagnosticFields(field, sanitize));
  return value !== null && typeof value === "object"
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, field]) => field !== undefined)
          .map(([key, field]) => [key, diagnosticFields(field, sanitize)]),
      )
    : value;
}

/** The schema is the field allowlist. Strip excess properties before inspecting any free text. */
export function projectInstallDiagnostics<S extends Schema.Decoder<unknown>>(
  schema: S,
  input: unknown,
): S["Type"] | undefined {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: "ignore" });
  const projected = decode(diagnosticFields(input, false));
  if (projected._tag === "None") return undefined;
  const sanitized = decode(diagnosticFields(projected.value, true));
  return sanitized._tag === "Some" ? sanitized.value : undefined;
}
