import * as Schema from "effect/Schema";
import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { IngressChannel, IngressTrustTier } from "./ingressProvenance.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

const key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{12,80}$/));
const revision = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
const endpoint = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
const member = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
const schedule = Schema.Struct({
  runAt: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/)),
  everyMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 120000, maximum: 31536000000 })),
  ),
  members: Schema.Array(member).check(Schema.isMinLength(3), Schema.isMaxLength(3)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(32000)),
  target: Schema.optionalKey(endpoint),
});
export const TimerDefinition = Schema.Struct({
  jobKey: key,
  revision,
  owner: endpoint,
  lineage: Schema.optionalKey(
    Schema.Struct({
      channel: IngressChannel,
      trustTier: IngressTrustTier,
      originLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    }),
  ),
  schedule,
  cancelled: Schema.Boolean,
});
export type TimerDefinition = typeof TimerDefinition.Type;

export const TimerInput = Schema.Struct({
  action: Schema.Literals(["arm", "status", "cancel"]),
  jobKey: key,
  revision: Schema.optionalKey(revision),
  schedule: Schema.optionalKey(schedule),
  occurrence: Schema.optionalKey(Schema.String),
});
export type TimerInput = typeof TimerInput.Type;
export const TimerPeerInput = Schema.Struct({
  action: Schema.Literals(["replicate", "inspect", "deliver"]),
  jobKey: key,
  definition: Schema.optionalKey(TimerDefinition),
  occurrence: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(revision),
});
export type TimerPeerInput = typeof TimerPeerInput.Type;
export const TimerEvidence = Schema.Struct({
  occurrence: Schema.String,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  acceptedAt: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  status: Schema.String,
});
export type TimerEvidence = typeof TimerEvidence.Type;
export const TimerReplica = Schema.Struct({
  environmentId: EnvironmentId,
  definition: Schema.NullOr(TimerDefinition),
  nextRunAt: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(TimerEvidence),
});
export type TimerReplica = typeof TimerReplica.Type;
export const TimerResult = Schema.Struct({
  jobKey: key,
  revision,
  cancelled: Schema.Boolean,
  runAt: Schema.String,
  everyMs: Schema.NullOr(Schema.Number),
  armed: Schema.Number,
  replicas: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      state: Schema.Literals(["armed", "cancelled", "spent", "unreachable", "mismatch"]),
      nextRunAt: Schema.NullOr(Schema.String),
      evidence: Schema.NullOr(TimerEvidence),
    }),
  ),
});
export type TimerResult = typeof TimerResult.Type;
