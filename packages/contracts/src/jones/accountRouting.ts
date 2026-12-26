import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaParser from "effect/SchemaParser";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ProjectId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderOptionSelections } from "../model.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "../providerPolicy.ts";

/** A fresh-launch request. A persisted model selection always names a concrete instance. */
export const AccountRouting = Schema.Struct({ mode: Schema.Literal("auto") });
export type AccountRouting = typeof AccountRouting.Type;

export const AutoRoutingFamily = Schema.Literals(["codex", "claudeAgent", "antigravity"]);
export type AutoRoutingFamily = typeof AutoRoutingFamily.Type;

export const FamilyLaunchSelection = Schema.Struct({
  family: AutoRoutingFamily,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});
export type FamilyLaunchSelection = typeof FamilyLaunchSelection.Type;
const LaunchSelection = Schema.Union([ModelSelection, FamilyLaunchSelection]);
const decodeLaunchSelection = SchemaParser.decodeUnknownEffect(LaunchSelection);

const routingLaunchFields = {
  family: Schema.optional(AutoRoutingFamily),
  driverKind: Schema.optional(ProviderDriverKind.annotate({ description: "Alias for family." })),
  model: TrimmedNonEmptyString,
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
};

const RoutingLaunchSelectionInput = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  ...routingLaunchFields,
}).pipe(
  Schema.decodeTo(
    Schema.toType(LaunchSelection),
    SchemaTransformation.transformEffect({
      decode: ({ driverKind, family, ...selection }, options) =>
        decodeLaunchSelection({ ...selection, family: family ?? driverKind }, options),
      encode: (selection) => Effect.succeed(selection),
    }),
  ),
);

// As upstream's OrchestratorMcpModelSelection: advertise a string instance id and keep the
// legacy `provider` alias decode-only. A family is the routing alternative, so only the model
// is required.
const RoutingLaunchSelectionJsonSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    instanceId: Schema.optional(
      Schema.String.annotate({ description: "Required unless `family` is set." }),
    ),
    ...routingLaunchFields,
  }),
).schema;

export const RoutingLaunchSelection = Schema.Any.check(
  Schema.makeFilter(() => true, { toJsonSchema: () => RoutingLaunchSelectionJsonSchema }),
).pipe(
  Schema.decodeTo(RoutingLaunchSelectionInput, SchemaTransformation.passthrough({ strict: false })),
);
export type RoutingLaunchSelection = typeof RoutingLaunchSelection.Type;

const AccountKey = Schema.NonEmptyString;
export type AccountKey = typeof AccountKey.Type;

const RoutingStrategy = Schema.Literals(["ordered", "balanced"]);
export type RoutingStrategy = typeof RoutingStrategy.Type;

const PhaseUntil = Schema.Literals(["allHitWeeklyZero", "allHitAnyAccountWindowZero"]);
export type PhaseUntil = typeof PhaseUntil.Type;

const DrainTo = Schema.Literals(["zero", "normal"]);
export type DrainTo = typeof DrainTo.Type;

const WhenStalled = Schema.Literals(["spill", "wait"]);
export type WhenStalled = typeof WhenStalled.Type;

const OnComplete = Schema.Literals(["baseline", "hold"]);
export type OnComplete = typeof OnComplete.Type;

export const AgentPinMode = Schema.Literals(["honor", "reroute_during_rules", "always_reroute"]);
export type AgentPinMode = typeof AgentPinMode.Type;

export const AccountRoutingPhase = Schema.Struct({
  id: Schema.NonEmptyString,
  accounts: Schema.Array(AccountKey),
  strategy: RoutingStrategy,
  drainTo: DrainTo,
  until: PhaseUntil,
  whenStalled: WhenStalled,
});
export type AccountRoutingPhase = typeof AccountRoutingPhase.Type;

export const AccountRoutingRule = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  enabled: Schema.Boolean,
  startsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  phases: Schema.Array(AccountRoutingPhase),
  onComplete: OnComplete,
  refreshLongRunners: Schema.optionalKey(Schema.Boolean),
});
export type AccountRoutingRule = typeof AccountRoutingRule.Type;

const BillingSafetyAttestation = Schema.Struct({
  accountKey: AccountKey,
  paidSafety: Schema.Literal("owner_attested_off"),
  issuedAt: Schema.String,
  expiresAt: Schema.String,
});

export const FamilyRoutingPolicy = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  family: ProviderDriverKind,
  revision: Schema.Int,
  epoch: Schema.Int,
  updatedAt: Schema.String,
  agentPins: AgentPinMode,
  exclude: Schema.Array(AccountKey),
  billingSafetyAttestations: Schema.optionalKey(Schema.Array(BillingSafetyAttestation)),
  rules: Schema.Array(AccountRoutingRule),
});
export type FamilyRoutingPolicy = typeof FamilyRoutingPolicy.Type;

export const AccountRoutingProvenance = Schema.Struct({
  policyRevision: Schema.Int,
  familyEpoch: Schema.Int,
  ruleId: Schema.NullOr(Schema.String),
  phaseIndex: Schema.NullOr(Schema.Int),
  agentPinHint: Schema.optionalKey(ProviderInstanceId),
});
export type AccountRoutingProvenance = typeof AccountRoutingProvenance.Type;

export const AccountRoutingEpoch = Schema.Struct({
  family: AutoRoutingFamily,
  epoch: Schema.Int,
  activeRule: Schema.NullOr(Schema.Struct({ id: Schema.String, label: Schema.String })),
});
export const AccountRoutingReadInput = Schema.Struct({ family: AutoRoutingFamily });
export const AccountRoutingStatus = Schema.Struct({
  ...AccountRoutingEpoch.fields,
  revision: Schema.Int,
  policy: Schema.NullOr(FamilyRoutingPolicy),
  latches: Schema.Array(
    Schema.Struct({
      ruleId: Schema.String,
      phaseIndex: Schema.Int,
      accountKey: AccountKey,
      hitAt: Schema.String,
      reason: Schema.Literals(["weeklyZero", "accountWindowZero"]),
      resetsAt: Schema.optionalKey(Schema.Number),
    }),
  ),
});
export const AccountRoutingPreviewInput = Schema.Struct({
  projectId: ProjectId,
  family: AutoRoutingFamily,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
});
export type AccountRoutingPreviewInput = typeof AccountRoutingPreviewInput.Type;
export const AccountRoutingDropReason = Schema.Literals([
  "identityMissing",
  "identityUnverified",
  "settingsOverride",
  "modelUnsupported",
  "probeError",
  "probeTimeout",
  "modeUnsupported",
  "providerUnavailable",
  "billingSafetyUnverified",
  "paidUsageEnabled",
]);
export type AccountRoutingDropReason = typeof AccountRoutingDropReason.Type;

export const AccountRoutingPreview = Schema.Struct({
  eligible: Schema.Boolean,
  selectedInstanceId: Schema.NullOr(ProviderInstanceId),
  preferredAccounts: Schema.Array(AccountKey),
  ...AccountRoutingProvenance.fields,
  reason: Schema.Literals(["selected", "noAllowance", "ruleComplete", "phaseStalled"]),
  nextReset: Schema.NullOr(Schema.Number),
  billingSafety: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        accountKey: AccountKey,
        status: Schema.Literals(["on", "verified_off", "unknown"]),
        // Only a server that still needs an owner attestation sends true.
        attestationAllowed: Schema.Boolean,
        paidOnVeto: Schema.Boolean,
        // What the server decided. Servers that required attestations omit it.
        decision: Schema.optionalKey(
          Schema.Literals([
            "verified_off",
            "reported_off",
            "unreported",
            "reported_limited",
            "unknown",
            "on",
          ]),
        ),
      }),
    ),
  ),
  // Keep legacy candidate rows readable by independently upgraded clients.
  candidateDrops: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        reason: AccountRoutingDropReason,
        // Says more than `reason`, whose list is closed. Clients ignore a value they do not know.
        detail: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        accountKey: AccountKey,
        reason: Schema.Literals([
          "selected",
          "selectedUnverified",
          "available",
          "excluded",
          "outsidePhase",
          "ruleComplete",
          "noAllowance",
          "unverified",
          "alias",
        ]),
      }),
    ),
  ),
});
export const AccountRoutingRearmInput = Schema.Struct({
  family: AutoRoutingFamily,
  ruleId: TrimmedNonEmptyString,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const RuleAction = Schema.Struct({
  label: TrimmedNonEmptyString,
  expiresAt: Schema.optionalKey(Schema.String),
  onComplete: Schema.optionalKey(OnComplete),
});
const routingUpdateFields = {
  family: AutoRoutingFamily,
  expectedRevision: AccountRoutingRearmInput.fields.expectedRevision,
  // Probe aliases against this project's provider and model configuration when supplied.
  context: Schema.optionalKey(
    Schema.Struct({
      projectId: ProjectId,
      model: TrimmedNonEmptyString,
      runtimeMode: Schema.optionalKey(RuntimeMode),
    }),
  ),
};
const routingActions = [
  Schema.Struct({
    type: Schema.Literal("replace"),
    agentPins: AgentPinMode,
    exclude: Schema.Array(AccountKey),
    rules: Schema.Array(AccountRoutingRule),
  }),
  Schema.Struct({ type: Schema.Literal("burn"), ...RuleAction.fields, account: AccountKey }),
  Schema.Struct({
    type: Schema.Literal("phases"),
    ...RuleAction.fields,
    phases: Schema.Array(AccountRoutingPhase),
  }),
  Schema.Struct({ type: Schema.Literal("exclude"), accounts: Schema.Array(AccountKey) }),
  Schema.Struct({ type: Schema.Literal("off") }),
  Schema.Struct({ type: Schema.Literal("rearm"), ruleId: TrimmedNonEmptyString }),
] as const;

// The agent-facing update tool keeps its existing action set.
export const AccountRoutingAgentUpdateInput = Schema.Struct({
  ...routingUpdateFields,
  action: Schema.Union(routingActions),
});
export const AccountRoutingUpdateInput = Schema.Struct({
  ...routingUpdateFields,
  action: Schema.Union([
    ...routingActions,
    Schema.Struct({
      type: Schema.Literal("attest"),
      accountKey: AccountKey,
      expiresAt: TrimmedNonEmptyString,
    }),
    Schema.Struct({ type: Schema.Literal("revokeAttestation"), accountKey: AccountKey }),
  ]),
});
export type AccountRoutingUpdateInput = typeof AccountRoutingUpdateInput.Type;
export class AccountRoutingControlError extends Schema.TaggedError<
  AccountRoutingControlError,
  { readonly brand: unique symbol }
>()("AccountRoutingControlError", {
  code: Schema.Literals(["revision_conflict", "invalid_request", "verification_unavailable"]),
  message: Schema.String,
  actualRevision: Schema.optionalKey(Schema.Int),
}) {}
