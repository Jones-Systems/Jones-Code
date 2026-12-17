import * as Schema from "effect/Schema";
import { ProviderOptionSelection } from "../model.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { ModelSelection } from "../modelSelection.ts";
import {
  NonNegativeInt,
  MessageId,
  RunId,
  RunAttemptId,
  ProviderThreadId,
  ProviderSessionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { RuntimeIdentityAttestation } from "./providerRuntimeIdentity.ts";

export const ThreadExecutionPrecondition = Schema.Struct({
  runId: RunId,
  attemptId: RunAttemptId,
  providerThreadId: ProviderThreadId,
  providerSessionId: ProviderSessionId,
  runtimeGeneration: TrimmedNonEmptyString,
});
export type ThreadExecutionPrecondition = typeof ThreadExecutionPrecondition.Type;

export const ThreadConfigurationEvidence = Schema.Struct({
  configurationRevision: NonNegativeInt,
  savedSelection: ModelSelection,
  executionPrecondition: Schema.NullOr(ThreadExecutionPrecondition),
  currentExecution: Schema.NullOr(
    Schema.Struct({
      runId: RunId,
      attemptId: Schema.NullOr(RunAttemptId),
      requestedSelection: ModelSelection,
      providerObservation: Schema.NullOr(RuntimeIdentityAttestation),
      reasoningEffortObservation: Schema.Literal("unavailable"),
    }),
  ),
});
export type ThreadConfigurationEvidence = typeof ThreadConfigurationEvidence.Type;

export const LiveCodexServiceTierInput = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  runtimeGeneration: TrimmedNonEmptyString,
  expectedConfigurationRevision: NonNegativeInt,
  serviceTier: Schema.Literals(["default", "ultrafast"]),
  onUnsupported: Schema.Literals(["leave_running", "queue_continuation"]),
});
export type LiveCodexServiceTierInput = typeof LiveCodexServiceTierInput.Type;

export const LiveCodexServiceTierResult = Schema.Struct({
  runId: RunId,
  attemptId: RunAttemptId,
  savedTier: LiveCodexServiceTierInput.fields.serviceTier,
  liveRequest: Schema.Literals(["confirmed", "unsupported", "unconfirmed", "stale"]),
  providerObservedTier: Schema.NullOr(Schema.String),
  rollover: Schema.Literals([
    "not_requested",
    "not_needed",
    "queued",
    "refused",
    "withheld",
    "unconfirmed",
  ]),
  continuation: Schema.NullOr(
    Schema.Struct({
      sequence: NonNegativeInt,
      messageId: MessageId,
    }),
  ),
});
export type LiveCodexServiceTierResult = typeof LiveCodexServiceTierResult.Type;

export const ThreadSelfConfigurationInput = Schema.Struct({
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  modelSelection: Schema.Struct({
    instanceId: ProviderInstanceId,
    model: TrimmedNonEmptyString,
    options: Schema.optionalKey(Schema.Array(ProviderOptionSelection)),
  }),
  expectedConfigurationRevision: NonNegativeInt,
  executionPrecondition: ThreadExecutionPrecondition,
});
export type ThreadSelfConfigurationInput = typeof ThreadSelfConfigurationInput.Type;
export const THREAD_SELF_CONFIGURATION_APPLICATION =
  "Applies to subsequently admitted runs that inherit this selection; this operation does not alter the current run or already captured runs.";
export const ThreadSelfConfigurationResult = Schema.Struct({
  acceptance: Schema.Struct({
    threadId: ThreadId,
    sequence: NonNegativeInt,
    committedSelection: ModelSelection,
    protectedExecution: ThreadExecutionPrecondition,
    application: Schema.Literal("subsequently_admitted_inheriting_runs"),
    applicationMessage: Schema.Literal(THREAD_SELF_CONFIGURATION_APPLICATION),
  }),
  freshObservation: ThreadConfigurationEvidence,
});
export type ThreadSelfConfigurationResult = typeof ThreadSelfConfigurationResult.Type;

// An inherited composer snapshot is display state; the server owns current saved defaults.
export function resolveMessageModelSelection(
  command: {
    readonly modelSelection?: ModelSelection | undefined;
    readonly modelSelectionExplicit?: boolean | undefined;
  },
  savedSelection: ModelSelection,
): ModelSelection {
  return command.modelSelectionExplicit === false
    ? savedSelection
    : (command.modelSelection ?? savedSelection);
}
