import * as Schema from "effect/Schema";
import { CONSUMER_LIMITS } from "./ConsumerProbe.ts";
import type { DutyIdentity } from "./DutyIdentity.ts";
import type { NativeDutyOwner } from "./NativeDutyOwner.ts";
import type { RetirementReceipt } from "./Receipts.ts";

const strings = Schema.mutable(Schema.Array(Schema.String));
const fields = Schema.Record(Schema.String, Schema.String);
const binding = Schema.Struct({
  path: Schema.String,
  dev: Schema.Number,
  ino: Schema.Number,
  git_dir: Schema.String,
  git_dir_dev: Schema.Number,
  git_dir_ino: Schema.Number,
  git_common_dir: Schema.String,
  admin_id: Schema.String,
  breadcrumb_id: Schema.NullOr(Schema.String),
});
const host = Schema.Struct({
  host: Schema.String,
  boot_id: Schema.String,
  pid: Schema.Number,
  process_start: Schema.String,
  process_namespace: Schema.String,
});
export const DutyIdentityJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      status: Schema.Literal("bound"),
      incarnation: Schema.String,
      binding: Schema.Struct({
        path: Schema.String,
        dev: Schema.String,
        ino: Schema.String,
        gitDirectory: Schema.String,
        gitDevice: Schema.String,
        gitInode: Schema.String,
        commonDirectory: Schema.String,
      }),
    }),
    Schema.Struct({
      status: Schema.Literal("unbound"),
      reason: Schema.Literal("native_worktree_identity_unavailable"),
      nextAction: Schema.String,
    }),
  ]),
) satisfies Schema.Codec<DutyIdentity, string>;
export const NativeDutyOwnerJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      schema: Schema.Literal("workspace-duty-owner/v1"),
      type: Schema.Literal("in-process"),
      host,
      nonce: Schema.String,
    }),
    Schema.Struct({
      schema: Schema.Literal("workspace-duty-owner/v1"),
      type: Schema.Literal("native-session"),
      host,
      pid: Schema.Number,
      start: Schema.String,
      session: Schema.String,
    }),
    Schema.Struct({
      schema: Schema.Literal("workspace-duty-owner/v1"),
      type: Schema.Literal("unresolved"),
      host: Schema.optionalKey(host),
      reason: Schema.String,
      nextAction: Schema.String,
    }),
  ]),
) satisfies Schema.Codec<NativeDutyOwner, string>;
export const DutyHolderJson = Schema.fromJsonString(
  Schema.Struct({
    serverPid: Schema.Number,
    nonce: Schema.String,
    kind: Schema.String,
    owner: Schema.String,
  }),
);
export const QueuedHolderJson = Schema.fromJsonString(
  Schema.Struct({ runId: Schema.String, threadId: Schema.String }),
);
export const SettlementHolderJson = Schema.fromJsonString(
  Schema.Struct({
    eventId: Schema.String,
    projectId: Schema.String,
    branch: Schema.NullOr(Schema.String),
  }),
);
const detail = Schema.Struct({
  reason: Schema.String,
  target: Schema.String,
  root: Schema.String,
  category: Schema.Literals([
    "active_use",
    "unique_work",
    "missing_proof",
    "unavailable_observation",
    "protection",
  ]),
  fact: Schema.String,
  missingFact: Schema.NullOr(Schema.String),
  lineage: Schema.Array(fields),
  nextAction: Schema.String,
});
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const processPolicy = Schema.Struct({
  policy: Schema.Literal("linux-systemd-user-manager-main/v1"),
  provenance: Schema.Literal("local-system-manager-and-proc-metadata"),
  assurance: Schema.Literal("accepted-exclusion-not-non-use"),
  rawStatus: Schema.Literals(["complete", "partial", "unavailable"]),
  effectiveStatus: Schema.Literals(["complete", "partial", "unavailable"]),
  deniedInstances: count,
  verifiedExclusions: count,
  unclassifiedInstances: count,
  nonExemptErrors: count,
  classes: Schema.Struct({ "system-user-manager-main": count }),
  reasons: Schema.Struct({
    unavailable: Schema.optionalKey(count),
    identity: Schema.optionalKey(count),
    provenance: Schema.optionalKey(count),
    changed: Schema.optionalKey(count),
    bounds: Schema.optionalKey(count),
    timeout: Schema.optionalKey(count),
  }),
  basisDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
}).check(
  Schema.makeFilter(
    (value) =>
      value.verifiedExclusions <= 16 &&
      value.deniedInstances === value.verifiedExclusions + value.unclassifiedInstances &&
      value.classes["system-user-manager-main"] === value.verifiedExclusions &&
      Object.values(value.reasons).reduce((sum, n) => sum + n, 0) === value.unclassifiedInstances &&
      (value.effectiveStatus !== "complete" ||
        value.rawStatus === "complete" ||
        (value.rawStatus === "partial" &&
          value.deniedInstances > 0 &&
          value.unclassifiedInstances === 0 &&
          value.nonExemptErrors === 0)),
  ),
);
// Both fields are optional so a receipt written before preservation planning still decodes.
const preservePlan = Schema.Struct({
  schema: Schema.Literal("workspace-preserve-plan/v1"),
  selected: strings,
  deletions: strings,
  excluded: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        reason: Schema.String,
        origin: Schema.Literals(["tracked", "untracked"]),
      }),
    ),
  ),
  selectedBytes: count,
  excludedBytes: count,
});
const recoverability = Schema.Struct({
  schema: Schema.Literal("workspace-recoverability/v1"),
  verdict: Schema.Literals(["recreatable", "retirable_after_preserve", "held", "unknown"]),
  reasons: Schema.Record(
    Schema.String,
    Schema.Literals(["preservable", "unrecreatable", "liveness", "unobserved"]),
  ),
  regenerable: strings,
});
const qualification = Schema.Struct({
  schema: Schema.Literal("workspace-qualification/v1"),
  authority_effect: Schema.Literal("none"),
  outcome: Schema.Literals(["retirable", "hold", "unknown"]),
  level: Schema.NullOr(Schema.Literals(["contained", "branch-retained"])),
  reasons: strings,
  decision: Schema.Literals(["propose", "hold", "unknown"]),
  observationMs: Schema.Number,
  binding: Schema.optionalKey(binding),
  head: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  containingRefs: Schema.optionalKey(strings),
  preservationTips: Schema.optionalKey(strings),
  untrackedPaths: Schema.optionalKey(strings),
  ignored: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          path: Schema.String,
          outcome: Schema.Literals(["disposable", "hold", "unknown"]),
          reason: Schema.NullOr(Schema.String),
          basis: Schema.optionalKey(Schema.String),
          manifestSha256: Schema.optionalKey(Schema.String),
          paths: Schema.optionalKey(Schema.Array(Schema.String)),
          count: Schema.optionalKey(Schema.Number),
        }),
      ),
    ),
  ),
  recoverability: Schema.optionalKey(recoverability),
  preservePlan: Schema.optionalKey(preservePlan),
  consumers: Schema.optionalKey(
    Schema.Struct({
      holds: strings,
      unknown: strings,
      coverage: Schema.Record(
        Schema.String,
        Schema.Struct({
          processPolicy: Schema.optionalKey(processPolicy),
          status: Schema.String,
          ageMs: Schema.Number,
          limits: Schema.Array(Schema.String),
          reason: Schema.NullOr(Schema.String),
        }),
      ),
      limits: Schema.Tuple([
        Schema.Literal(CONSUMER_LIMITS[0]),
        Schema.Literal(CONSUMER_LIMITS[1]),
        Schema.Literal(CONSUMER_LIMITS[2]),
        Schema.Literal(CONSUMER_LIMITS[3]),
        Schema.Literal(CONSUMER_LIMITS[4]),
      ]),
    }),
  ),
  capturedConfig: Schema.optionalKey(fields),
  sparsePatterns: Schema.optionalKey(Schema.String),
  adminDigest: Schema.optionalKey(Schema.String),
  checkoutDigest: Schema.optionalKey(Schema.String),
  fingerprint: Schema.optionalKey(Schema.String),
  details: Schema.optionalKey(Schema.mutable(Schema.Array(detail))),
  lineageObservation: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["available", "partial", "unavailable"]),
      lineage: Schema.mutable(Schema.Array(fields)),
    }),
  ),
});
// Optional on the receipt, so a receipt written before preserve branches still decodes.
const preserve = Schema.Struct({
  branch: Schema.String,
  sha: Schema.String,
  remote: Schema.NullOr(Schema.String),
  verification: Schema.Literals(["remote_verified", "local_only"]),
  excluded: Schema.mutable(
    Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  ),
  restore: Schema.String,
  forced: Schema.Boolean,
  readback: Schema.optionalKey(
    Schema.Struct({
      local: Schema.Literals(["verified", "failed"]),
      remote: Schema.Literals(["verified", "failed", "not_applicable"]),
    }),
  ),
});
export const RetirementReceiptJson = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal("worktree-retirement/v1"),
    id: Schema.String,
    cause: Schema.Literals(["settlement", "sweep", "deletion", "owner_action"]),
    state: Schema.Literals(["intent", "retired", "not_retired", "partial", "unknown"]),
    binding,
    incarnation: Schema.String,
    qualification,
    coverage: Schema.Unknown,
    preservationRefs: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          ref: Schema.String,
          head: Schema.String,
        }),
      ),
    ),
    journal: Schema.String,
    disposed: strings,
    reasons: strings,
    limits: Schema.Array(Schema.String),
    removalDiagnostic: Schema.optionalKey(Schema.String),
    bytes: Schema.Struct({
      logical: Schema.NullOr(Schema.Number),
      allocated: Schema.NullOr(Schema.Number),
      statvfs_delta: Schema.NullOr(Schema.Number),
    }),
    preserve: Schema.optionalKey(preserve),
  }),
) satisfies Schema.Codec<RetirementReceipt, string>;
