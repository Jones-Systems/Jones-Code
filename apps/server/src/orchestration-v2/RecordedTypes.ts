import type { PreparedCheckout } from "../jones/orchestration/PreparedCheckout.ts";
import type { ApplicationProjectEvent } from "@t3tools/contracts/applicationEvent";
import {
  CommandId,
  EventId,
  RunId,
  ThreadId,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ThreadTurnDispatchGuard } from "@t3tools/contracts/legacyOrchestrationCompatibility";
import {
  type OrchestrationV2ServerCommand,
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadJson,
  OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  OrchestrationV2LegacyBootstrapPolicy,
  OrchestrationV2PrivateEvent,
  OrchestrationV2Run,
  OrchestrationV2RunJson,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestrationDispatchTarget } from "@t3tools/contracts/providerQueue";
import * as Schema from "effect/Schema";
import * as SchemaParser from "effect/SchemaParser";
import type {
  pullRequestSettlement,
  PullRequestSettlement,
} from "../jones/orchestration/PullRequestSettlement.ts";

const legacyOwnedTerminalControlShape = Schema.Struct({
  version: Schema.Literal(1),
  policy: OrchestrationV2LegacyBootstrapPolicy,
  runId: RunId,
  threadId: ThreadId,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  preparationGeneration: Schema.String,
  terminalId: Schema.String,
  generation: Schema.String,
});
export const LegacyOwnedTerminalControl = Schema.declareConstructor<
  typeof legacyOwnedTerminalControlShape.Type,
  typeof legacyOwnedTerminalControlShape.Encoded
>()(
  [legacyOwnedTerminalControlShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyOwnedTerminalControl = typeof LegacyOwnedTerminalControl.Type;
const legacyNoTerminalControlShape = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("no_control"),
  policy: OrchestrationV2LegacyBootstrapPolicy,
  runId: RunId,
  threadId: ThreadId,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  preparationGeneration: Schema.String,
  workspacePath: Schema.String,
  projectWorkspaceRoot: Schema.String,
});
export const LegacyNoTerminalControl = Schema.declareConstructor<
  typeof legacyNoTerminalControlShape.Type,
  typeof legacyNoTerminalControlShape.Encoded
>()(
  [legacyNoTerminalControlShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyNoTerminalControl = typeof LegacyNoTerminalControl.Type;

const recordedThreadFields = {
  legacyBootstrapClaim: Schema.optional(OrchestrationV2LegacyBootstrapPolicy),
};
const legacyDeletionProvenanceFields = {
  version: Schema.Literal(1),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  policy: OrchestrationV2LegacyBootstrapPolicy,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  preparationGeneration: Schema.String,
  workspacePath: Schema.String,
  projectWorkspaceRoot: Schema.String,
  evidenceEventId: EventId,
};
const legacyDeletionProvenanceShape = Schema.Union([
  Schema.Struct({
    ...legacyDeletionProvenanceFields,
    type: Schema.Literal("bound_control"),
    control: LegacyOwnedTerminalControl,
  }),
  Schema.Struct({
    ...legacyDeletionProvenanceFields,
    type: Schema.Literal("no_control"),
    control: LegacyNoTerminalControl,
  }),
]);
export const LegacyDeletionProvenance = Schema.declareConstructor<
  typeof legacyDeletionProvenanceShape.Type,
  typeof legacyDeletionProvenanceShape.Encoded
>()(
  [legacyDeletionProvenanceShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyDeletionProvenance = typeof LegacyDeletionProvenance.Type;

export const LegacyReleaseDecision = Schema.Struct({
  version: Schema.Literal(1),
  status: Schema.Literal("rejected"),
  policy: OrchestrationV2LegacyBootstrapPolicy,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  evidenceEventId: EventId,
  deletion: Schema.optional(LegacyDeletionProvenance),
  guard: ThreadTurnDispatchGuard,
  reason: Schema.String,
  observed: Schema.Struct({
    snapshotSequence: NonNegativeInt,
    lastEventSequence: NonNegativeInt,
    target: Schema.NullOr(OrchestrationDispatchTarget),
  }),
});
export type LegacyReleaseDecision = typeof LegacyReleaseDecision.Type;

const legacyWorktreeInput = Schema.Struct({
  cwd: Schema.String,
  args: Schema.Array(Schema.String),
  worktreePath: Schema.String,
  commonDirectory: Schema.String,
  baseCommitOid: Schema.String,
  targetRef: Schema.String,
  before: Schema.optional(
    Schema.Struct({
      parentPath: Schema.String,
      parentRealPath: Schema.String,
      parentDevice: Schema.String,
      parentInode: Schema.String,
      commonDirectoryDevice: Schema.optional(Schema.String),
      commonDirectoryInode: Schema.optional(Schema.String),
      targetRefAbsent: Schema.Literal(true),
      registrationAbsent: Schema.Literal(true),
    }),
  ),
});
const legacySetupDefinition = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  command: Schema.String,
  async: Schema.Boolean,
  runOnWorktreeCreate: Schema.Boolean,
  definitionHash: Schema.String,
  projectCwd: Schema.String,
  cwd: Schema.String,
  terminalId: Schema.String,
  generation: Schema.String,
  shell: Schema.String,
  shellArgs: Schema.Array(Schema.String),
  commandLine: Schema.String,
  completionToken: Schema.NullOr(Schema.String),
  env: Schema.Struct({
    T3CODE_PROJECT_ROOT: Schema.String,
    T3CODE_WORKTREE_PATH: Schema.optional(Schema.String),
    COLORTERM: Schema.Literal(""),
    NO_COLOR: Schema.Literal("1"),
    FORCE_COLOR: Schema.Literal("0"),
  }),
});
const legacyMaterialClaim = Schema.Struct({
  path: Schema.String,
  realPath: Schema.String,
  device: Schema.String,
  inode: Schema.String,
  parentRealPath: Schema.String,
  gitDirectory: Schema.String,
  commonDirectory: Schema.String,
  registeredPath: Schema.String,
  headRef: Schema.String,
  headOid: Schema.String,
  parentDevice: Schema.optional(Schema.String),
  parentInode: Schema.optional(Schema.String),
  dotGitDevice: Schema.optional(Schema.String),
  dotGitInode: Schema.optional(Schema.String),
  gitDirectoryDevice: Schema.optional(Schema.String),
  gitDirectoryInode: Schema.optional(Schema.String),
  commonDirectoryDevice: Schema.optional(Schema.String),
  commonDirectoryInode: Schema.optional(Schema.String),
});
const legacyStepInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["worktree.add", "worktree.submodules", "worktree.base-config"]),
    input: legacyWorktreeInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("branch.rename"),
    input: Schema.Struct({
      claim: legacyMaterialClaim,
      oldRef: Schema.String,
      oldOid: Schema.String,
      targetRef: Schema.String,
      exactName: Schema.Boolean,
      args: Schema.Array(Schema.String),
    }),
  }),
  Schema.Struct({ kind: Schema.Literal("setup.open"), input: legacySetupDefinition }),
  Schema.Struct({
    kind: Schema.Literal("setup.write"),
    input: Schema.Struct({
      terminalId: Schema.String,
      generation: Schema.String,
      definitionHash: Schema.String,
      commandLine: Schema.String,
      completionToken: Schema.NullOr(Schema.String),
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("setup.completion"),
    input: Schema.Struct({
      terminalId: Schema.String,
      generation: Schema.String,
      definitionHash: Schema.String,
      completionToken: Schema.String,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("terminal.close"),
    input: Schema.Struct({
      terminalId: Schema.String,
      generation: Schema.String,
      deleteHistory: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("worktree.remove"),
    input: Schema.Struct({
      claim: legacyMaterialClaim,
      cwd: Schema.String,
      force: Schema.Boolean,
      args: Schema.Array(Schema.String),
    }),
  }),
]);
const legacyPreparationStep = Schema.Struct({
  effectId: Schema.String,
  inputHash: Schema.String,
  effect: legacyStepInput,
  intentCommandId: CommandId,
  intentEventId: EventId,
  state: Schema.Literals([
    "intent",
    "known_no_effect_failure",
    "known_succeeded",
    "known_started",
    "known_completed_failure",
    "known_partial",
    "unknown",
    "known_cancelled_cleaned",
  ]),
  outcomeCommandId: Schema.optional(CommandId),
  outcomeEventId: Schema.optional(EventId),
  evidence: Schema.optional(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("never_invoked"),
        owner: Schema.Literals(["git", "terminal", "setup"]),
        reason: Schema.Literals(["admission_refused", "input_validation_failed"]),
      }),
      Schema.Struct({ type: Schema.Literal("worktree_claim"), claim: legacyMaterialClaim }),
      Schema.Struct({
        type: Schema.Literal("settled_git"),
        exitCode: Schema.Number,
        claim: Schema.optional(legacyMaterialClaim),
      }),
      Schema.Struct({
        type: Schema.Literal("terminal_generation"),
        terminalId: Schema.String,
        generation: Schema.String,
        shell: Schema.String,
        shellArgs: Schema.Array(Schema.String),
      }),
      Schema.Struct({
        type: Schema.Literal("terminal_write"),
        terminalId: Schema.String,
        generation: Schema.String,
        inputCount: NonNegativeInt,
      }),
      Schema.Struct({
        type: Schema.Literal("setup_completion"),
        terminalId: Schema.String,
        generation: Schema.String,
        exitCode: Schema.NullOr(Schema.Number),
        durationMs: NonNegativeInt,
      }),
      Schema.Struct({
        type: Schema.Literal("control_stopped"),
        terminalId: Schema.String,
        generation: Schema.String,
      }),
      Schema.Struct({
        type: Schema.Literal("unknown"),
        reason: Schema.Literals([
          "outcome_lost",
          "partial_material",
          "ownership_changed",
          "owner_refused",
          "process_result_unavailable",
        ]),
      }),
    ]),
  ),
});
const legacyPreparationShape = Schema.Struct({
  version: Schema.Literal(1),
  policy: OrchestrationV2LegacyBootstrapPolicy,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  generation: Schema.String,
  projectWorkspaceRoot: Schema.String,
  commonDirectory: Schema.NullOr(Schema.String),
  setup: Schema.Union([
    Schema.Struct({ status: Schema.Literals(["unresolved", "opted_out", "no_script"]) }),
    Schema.Struct({ status: Schema.Literal("resolved"), definition: legacySetupDefinition }),
  ]),
  steps: Schema.Array(legacyPreparationStep),
});
export const LegacyPreparation = Schema.declareConstructor<
  typeof legacyPreparationShape.Type,
  typeof legacyPreparationShape.Encoded
>()(
  [legacyPreparationShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyPreparation = typeof LegacyPreparation.Type;
const legacyPreparationUpdateShape = Schema.Union([
  Schema.Struct({ type: Schema.Literal("initialize"), preparation: LegacyPreparation }),
  Schema.Struct({ type: Schema.Literals(["intent", "outcome"]), step: legacyPreparationStep }),
  Schema.Struct({
    type: Schema.Literal("setup-policy"),
    setup: legacyPreparationShape.fields.setup,
  }),
]);
export const LegacyPreparationUpdate = Schema.declareConstructor<
  typeof legacyPreparationUpdateShape.Type,
  typeof legacyPreparationUpdateShape.Encoded
>()(
  [legacyPreparationUpdateShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyPreparationUpdate = typeof LegacyPreparationUpdate.Type;

const legacyFailureDeletionShape = Schema.Struct({
  basis: Schema.Literal("workspace_failure"),
  provenance: LegacyDeletionProvenance,
  failureCommandId: CommandId,
  failureEvidenceEventId: EventId,
  failureEventSequence: NonNegativeInt,
  failureReceiptSequence: NonNegativeInt,
});
export const LegacyFailureDeletionProvenance = Schema.declareConstructor<
  typeof legacyFailureDeletionShape.Type,
  typeof legacyFailureDeletionShape.Encoded
>()(
  [legacyFailureDeletionShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyFailureDeletionProvenance = typeof LegacyFailureDeletionProvenance.Type;

const legacyFailureDecisionShape = Schema.Struct({
  version: Schema.Literal(1),
  status: Schema.Literal("known_workspace_failure"),
  policy: OrchestrationV2LegacyBootstrapPolicy,
  claimEventId: EventId,
  claimSequence: NonNegativeInt,
  claimReceiptSequence: NonNegativeInt,
  birthEventId: EventId,
  birthSequence: NonNegativeInt,
  birthReceiptSequence: NonNegativeInt,
  preparationGeneration: Schema.String,
  projectWorkspaceRoot: Schema.String,
  workspacePath: Schema.String,
  failedEffectId: Schema.String,
  failedInputHash: Schema.String,
  outcomeCommandId: CommandId,
  outcomeEventId: EventId,
  outcomeEventSequence: NonNegativeInt,
  outcomeReceiptSequence: NonNegativeInt,
  failureCommandId: CommandId,
  evidenceEventId: EventId,
  deletion: Schema.optional(LegacyFailureDeletionProvenance),
});
export const LegacyPreparationFailureDecision = Schema.declareConstructor<
  typeof legacyFailureDecisionShape.Type,
  typeof legacyFailureDecisionShape.Encoded
>()(
  [legacyFailureDecisionShape],
  ([codec]) =>
    (input, _ast, options) =>
      SchemaParser.decodeUnknownEffect(codec)(input, { ...options, onExcessProperty: "error" }),
);
export type LegacyPreparationFailureDecision = typeof LegacyPreparationFailureDecision.Type;

interface LegacyGuardRejectionDeleteIdentity {
  readonly type: "legacy-bootstrap.guard-rejection-delete";
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly legacyBootstrap: OrchestrationV2LegacyBootstrapPolicy;
}
export type LegacyGuardRejectionDeleteCommand = LegacyGuardRejectionDeleteIdentity &
  (
    | { readonly legacyOwnedControl: LegacyOwnedTerminalControl; readonly legacyNoControl?: never }
    | { readonly legacyNoControl: LegacyNoTerminalControl; readonly legacyOwnedControl?: never }
  );

export type LegacyFailureDeleteCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type: "legacy-bootstrap.failure-delete";
  }
> & { readonly legacyNoControl: LegacyNoTerminalControl };

type DelegationObservation =
  | "delegated_task.completion-delivery.acknowledge"
  | "delegated_task.wake-policy";

export type RecordedServerCommand =
  | Exclude<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "prepared-run.progress"
          | "prepared-run.release"
          | "prepared-run.fail"
          | "message.dispatch"
          | "thread.auto-settle"
          | DelegationObservation;
      }
    >
  | (Extract<OrchestrationV2ServerCommand, { readonly type: DelegationObservation }> & {
      /** Server-only precondition for an accepted delegate_task retry. */
      readonly replayOwnerRunId?: RunId;
    })
  | (Extract<OrchestrationV2ServerCommand, { readonly type: "thread.auto-settle" }> & {
      /** Only the settlement service supplies a revalidated decision and its sequence guard. */
      readonly [pullRequestSettlement]?: PullRequestSettlement;
    })
  | (Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }> & {
      readonly legacyBootstrap?: OrchestrationV2LegacyBootstrapPolicy;
      readonly workspaceRunSetupScript?: boolean;
    })
  | (Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "prepared-run.fail" | "prepared-run.release" | "prepared-run.progress" }
    > & {
      /** Private worker preconditions. Absence of a retry start means the initial preparation. */
      readonly retryStartedAt?: number;
      readonly preparedCheckout?: PreparedCheckout;
      readonly legacyPreparationUpdate?: LegacyPreparationUpdate;
    });

const recordedRunFields = {
  legacyPreparation: Schema.optional(LegacyPreparation),
  legacyReleaseDecision: Schema.optional(LegacyReleaseDecision),
  legacyPreparationFailureDecision: Schema.optional(LegacyPreparationFailureDecision),
  workspaceRunSetupScript: Schema.optional(Schema.Boolean),
  legacyBootstrap: Schema.optional(OrchestrationV2LegacyBootstrapPolicy),
  legacyPreparationFailureKnown: Schema.optional(Schema.Boolean),
};

export const RecordedAppThread = Schema.Struct({
  ...OrchestrationV2AppThread.fields,
  ...recordedThreadFields,
});
export type RecordedAppThread = typeof RecordedAppThread.Type;
export const RecordedAppThreadJson = Schema.Struct({
  ...OrchestrationV2AppThreadJson.fields,
  ...recordedThreadFields,
});
export type RecordedAppThreadJson = typeof RecordedAppThreadJson.Type;

export const RecordedRun = Schema.Struct({
  ...OrchestrationV2Run.fields,
  ...recordedRunFields,
});
export type RecordedRun = typeof RecordedRun.Type;
export const RecordedRunJson = Schema.Struct({
  ...OrchestrationV2RunJson.fields,
  ...recordedRunFields,
});
export type RecordedRunJson = typeof RecordedRunJson.Type;

type EventMemberForType<Member, EventType extends string> = Member extends {
  readonly Type: { readonly type: infer Types };
}
  ? EventType extends Types
    ? Member
    : never
  : never;

const eventTypePredicates = new Map(
  OrchestrationV2DomainEvent.members.map((event) => [event, Schema.is(event.fields.type)]),
);

type PublicEventMember = (typeof OrchestrationV2DomainEvent.members)[number];
// Extend each member separately so exact event extraction retains its discriminant.
const threadCreated = OrchestrationV2DomainEvent.members.find(
  (event): event is EventMemberForType<PublicEventMember, "thread.created"> =>
    eventTypePredicates.get(event)!("thread.created"),
);
const threadLifecycle = OrchestrationV2DomainEvent.members.find(
  (event): event is EventMemberForType<PublicEventMember, "thread.archived"> =>
    eventTypePredicates.get(event)!("thread.archived"),
);
const runCreated = OrchestrationV2DomainEvent.members.find(
  (event): event is EventMemberForType<PublicEventMember, "run.created"> =>
    eventTypePredicates.get(event)!("run.created"),
);
const runUpdated = OrchestrationV2DomainEvent.members.find(
  (event): event is EventMemberForType<PublicEventMember, "run.updated"> =>
    eventTypePredicates.get(event)!("run.updated"),
);
if (!threadCreated || !threadLifecycle || !runCreated || !runUpdated) {
  throw new Error("Missing upstream lifecycle event schema for recorded events.");
}
const ordinaryEvents = OrchestrationV2DomainEvent.members.filter(
  (
    event,
  ): event is Exclude<
    PublicEventMember,
    typeof threadCreated | typeof threadLifecycle | typeof runCreated | typeof runUpdated
  > =>
    event !== threadCreated &&
    event !== threadLifecycle &&
    event !== runCreated &&
    event !== runUpdated,
);
export const RecordedLifecycleEvent = Schema.Union([
  threadCreated.mapFields((fields) => ({ ...fields, payload: RecordedAppThread })),
  threadLifecycle.mapFields((fields) => ({ ...fields, payload: RecordedAppThread })),
  runCreated.mapFields((fields) => ({ ...fields, payload: RecordedRun })),
  runUpdated.mapFields((fields) => ({ ...fields, payload: RecordedRun })),
  ...ordinaryEvents,
]);
export type RecordedLifecycleEvent = typeof RecordedLifecycleEvent.Type;

const jsonEventTypePredicates = new Map(
  OrchestrationV2DomainEventJson.members.map((event) => [event, Schema.is(event.fields.type)]),
);

type PublicJsonEventMember = (typeof OrchestrationV2DomainEventJson.members)[number];
const threadCreatedJson = OrchestrationV2DomainEventJson.members.find(
  (event): event is EventMemberForType<PublicJsonEventMember, "thread.created"> =>
    jsonEventTypePredicates.get(event)!("thread.created"),
);
const threadLifecycleJson = OrchestrationV2DomainEventJson.members.find(
  (event): event is EventMemberForType<PublicJsonEventMember, "thread.archived"> =>
    jsonEventTypePredicates.get(event)!("thread.archived"),
);
const runCreatedJson = OrchestrationV2DomainEventJson.members.find(
  (event): event is EventMemberForType<PublicJsonEventMember, "run.created"> =>
    jsonEventTypePredicates.get(event)!("run.created"),
);
const runUpdatedJson = OrchestrationV2DomainEventJson.members.find(
  (event): event is EventMemberForType<PublicJsonEventMember, "run.updated"> =>
    jsonEventTypePredicates.get(event)!("run.updated"),
);
if (!threadCreatedJson || !threadLifecycleJson || !runCreatedJson || !runUpdatedJson) {
  throw new Error("Missing upstream JSON lifecycle event schema for recorded events.");
}
const ordinaryJson = OrchestrationV2DomainEventJson.members.filter(
  (
    event,
  ): event is Exclude<
    PublicJsonEventMember,
    | typeof threadCreatedJson
    | typeof threadLifecycleJson
    | typeof runCreatedJson
    | typeof runUpdatedJson
  > =>
    event !== threadCreatedJson &&
    event !== threadLifecycleJson &&
    event !== runCreatedJson &&
    event !== runUpdatedJson,
);
export const RecordedLifecycleEventJson = Schema.Union([
  threadCreatedJson.mapFields((fields) => ({ ...fields, payload: RecordedAppThreadJson })),
  threadLifecycleJson.mapFields((fields) => ({ ...fields, payload: RecordedAppThreadJson })),
  runCreatedJson.mapFields((fields) => ({ ...fields, payload: RecordedRunJson })),
  runUpdatedJson.mapFields((fields) => ({ ...fields, payload: RecordedRunJson })),
  ...ordinaryJson,
]);
export type RecordedLifecycleEventJson = typeof RecordedLifecycleEventJson.Type;

export const RecordedEvent = Schema.Union([RecordedLifecycleEvent, OrchestrationV2PrivateEvent]);
export type RecordedEvent = typeof RecordedEvent.Type;
export const RecordedEventJson = Schema.Union([
  RecordedLifecycleEventJson,
  OrchestrationV2PrivateEvent.members[0].mapFields((fields) => ({
    ...fields,
    occurredAt: Schema.DateTimeUtcFromString,
  })),
  OrchestrationV2PrivateEvent.members[1].mapFields((fields) => ({
    ...fields,
    occurredAt: Schema.DateTimeUtcFromString,
  })),
]);
export type RecordedEventJson = typeof RecordedEventJson.Type;

export const RecordedStoredEvent = Schema.Struct({
  sequence: NonNegativeInt,
  commandId: Schema.NullOr(CommandId),
  event: RecordedEvent,
});
export type RecordedStoredEvent = typeof RecordedStoredEvent.Type;
export const RecordedStoredLifecycleEvent = Schema.Struct({
  ...RecordedStoredEvent.fields,
  event: RecordedLifecycleEvent,
});
export type RecordedStoredLifecycleEvent = typeof RecordedStoredLifecycleEvent.Type;
export const RecordedStoredEventJson = Schema.Struct({
  ...RecordedStoredEvent.fields,
  event: RecordedEventJson,
});
export type RecordedStoredEventJson = typeof RecordedStoredEventJson.Type;

export const RecordedThreadProjection = Schema.Struct({
  ...OrchestrationV2ThreadProjection.fields,
  thread: RecordedAppThread,
  runs: Schema.Array(RecordedRun),
});
export type RecordedThreadProjection = typeof RecordedThreadProjection.Type;
export const RecordedThreadProjectionJson = Schema.Struct({
  ...OrchestrationV2ThreadProjectionJson.fields,
  thread: RecordedAppThreadJson,
  runs: Schema.Array(RecordedRunJson),
});
export type RecordedThreadProjectionJson = typeof RecordedThreadProjectionJson.Type;
export const RecordedThreadSnapshot = Schema.Struct({
  schemaVersion: NonNegativeInt,
  snapshotSequence: NonNegativeInt,
  projection: RecordedThreadProjection,
});
export type RecordedThreadSnapshot = typeof RecordedThreadSnapshot.Type;
export const RecordedThreadDetailSnapshot = Schema.Struct({
  ...OrchestrationV2ThreadDetailSnapshot.fields,
  projection: RecordedThreadProjection,
});
export type RecordedThreadDetailSnapshot = typeof RecordedThreadDetailSnapshot.Type;
export const RecordedThreadBoundedSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projection: RecordedThreadProjection,
  historyCursor: Schema.NullOr(TrimmedNonEmptyString),
  hasMoreHistory: Schema.Boolean,
  latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
  turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
  idTable: Schema.optionalKey(Schema.Literal(true)),
});
export type RecordedThreadBoundedSnapshot = typeof RecordedThreadBoundedSnapshot.Type;
export type ApplicationRecordedEvent = ApplicationProjectEvent | RecordedStoredEvent;
export type ApplicationRecordedLifecycleEvent =
  | ApplicationProjectEvent
  | RecordedStoredLifecycleEvent;
