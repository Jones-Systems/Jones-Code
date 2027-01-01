import * as Schema from "effect/Schema";
import { EnvironmentId, RunId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";

const key = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const instant = Schema.Int.check(Schema.isGreaterThan(0));
export const PauseProposal = Schema.Struct({
  driver: ProviderDriverKind,
  floor: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 25600 })),
  fallback: Schema.NullOr(percent),
});
export type PauseProposal = typeof PauseProposal.Type;
export const PauseRule = Schema.Struct({
  ...PauseProposal.fields,
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/)),
  mode: Schema.Literals(["preview", "on", "off"]),
  // A missing account must not shrink the denominator after a failed probe.
  expected: Schema.Array(key).check(Schema.isMaxLength(256)),
  allow: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, runId: RunId })),
});
export type PauseRule = typeof PauseRule.Type;
export const PauseRules = Schema.Array(PauseRule).check(
  Schema.isMaxLength(100),
  Schema.makeFilter(
    (rules) =>
      new Set(rules.map((r) => r.id)).size === rules.length || "Rule IDs must be distinct.",
  ),
);
export const PauseSettings = Schema.Struct({
  rules: PauseRules,
  proposal: Schema.NullOr(PauseProposal),
});
export type PauseSettings = typeof PauseSettings.Type;
export const PauseReading = Schema.Struct({
  key,
  driver: ProviderDriverKind,
  label: Schema.String,
  left: Schema.NullOr(percent),
  checked: Schema.Number,
  reset: Schema.NullOr(instant),
});
export type PauseReading = typeof PauseReading.Type;
export const PauseDecision = Schema.Struct({
  at: instant,
  reason: Schema.Literals(["clear", "unknown", "incomplete", "combined", "fallback"]),
  total: Schema.NullOr(Schema.Number),
  readings: Schema.Array(PauseReading),
});
export type PauseDecision = typeof PauseDecision.Type;
const entry = Schema.Struct({
  runId: RunId,
  threadId: ThreadId,
  title: Schema.String,
  owner: Schema.Boolean,
  state: Schema.Literals(["held", "running", "stopped", "interrupted", "unverified", "released"]),
  bypassed: Schema.optionalKey(Schema.Boolean),
  attempted: Schema.Boolean,
  notified: Schema.Boolean,
  requested: Schema.Boolean,
  releasedAt: Schema.NullOr(instant),
});
export type PauseEntry = typeof entry.Type;
export const PauseRecord = Schema.Struct({
  rule: PauseRule,
  origin: EnvironmentId,
  trigger: Schema.NullOr(PauseDecision),
  decision: PauseDecision,
  preview: Schema.optionalKey(PauseDecision),
  instances: Schema.Array(ProviderInstanceId),
  entries: Schema.Array(entry),
});
export type PauseRecord = typeof PauseRecord.Type;
export const PauseCopy = Schema.Struct({
  probe: Schema.optionalKey(Schema.Boolean),
  origin: EnvironmentId,
  revision: instant,
  rules: PauseRules,
  readings: Schema.Array(PauseReading),
  triggers: Schema.Array(Schema.Struct({ id: key, decision: PauseDecision })),
});
export type PauseCopy = typeof PauseCopy.Type;
export const PauseReceipt = Schema.Struct({
  environmentId: EnvironmentId,
  revision: Schema.Number,
  checked: Schema.Number,
  records: Schema.Array(PauseRecord),
  readings: Schema.Array(PauseReading),
});
export type PauseReceipt = typeof PauseReceipt.Type;
export const PauseMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  receipt: Schema.NullOr(PauseReceipt),
});
export type PauseMachine = typeof PauseMachine.Type;
export const PauseSendAnyway = Schema.Struct({ runId: RunId });
export const PauseReport = Schema.Struct({
  here: EnvironmentId,
  machines: Schema.Array(PauseMachine),
});
export type PauseReport = typeof PauseReport.Type;
