import { CommandId, EnvironmentId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { ImportedHistoryStart } from "@t3tools/contracts/jones/importedHistory";
import { ThreadSelfConfigurationInput } from "@t3tools/contracts/jones/threadSelfConfiguration";
import {
  OrchestrationV2Command,
  OrchestrationV2DomainEventJson,
  OrchestrationV2InternalCommand,
  OrchestrationV2LegacyBootstrapPolicy,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Tuple from "effect/Tuple";
import {
  OrchestrationEffectRequestV2,
  NativeOrchestrationEffectPayloadV2,
  type PendingOrchestrationEffectV2,
} from "../../orchestration-v2/EffectOutbox.ts";
import { CheckoutError, digest } from "./CheckoutProtocol.ts";
import {
  LegacyOwnedTerminalControl,
  LegacyNoTerminalControl,
} from "../../orchestration-v2/RecordedTypes.ts";

const privateDeleteIdentity = {
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  legacyBootstrap: OrchestrationV2LegacyBootstrapPolicy,
};
const PrivateDeleteCommand = Schema.Union([
  Schema.Struct({
    ...privateDeleteIdentity,
    type: Schema.Literal("legacy-bootstrap.guard-rejection-delete"),
    legacyOwnedControl: LegacyOwnedTerminalControl,
  }),
  Schema.Struct({
    ...privateDeleteIdentity,
    type: Schema.Literal("legacy-bootstrap.guard-rejection-delete"),
    legacyNoControl: LegacyNoTerminalControl,
  }),
  Schema.Struct({
    ...privateDeleteIdentity,
    type: Schema.Literal("legacy-bootstrap.failure-delete"),
    legacyNoControl: LegacyNoTerminalControl,
  }),
]);

const encodeEvent = Schema.encodeSync(OrchestrationV2DomainEventJson);
const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);
const encodeRequest = Schema.encodeSync(OrchestrationEffectRequestV2);
const encodeNative = Schema.encodeSync(NativeOrchestrationEffectPayloadV2);
// Use the contracts owner's exact internal schema so its authority fields and
// decoder cannot drift across syncs. Public wire schemas remain unchanged.
const internalCommand = OrchestrationV2InternalCommand;
const SelfConfigurationCommand = Schema.Struct({
  type: Schema.Literal("jones.thread.self-configure"),
  commandId: CommandId,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  input: ThreadSelfConfigurationInput,
});
const legacyInputs = {
  legacyBootstrap: Schema.optionalKey(OrchestrationV2LegacyBootstrapPolicy),
  legacyPreparationFailureKnown: Schema.optionalKey(Schema.Boolean),
};
// These private preconditions participate in command identity without widening the wire schema.
const preparationInputs = {
  retryStartedAt: Schema.optionalKey(Schema.Int),
  preparedCheckout: Schema.optionalKey(
    Schema.Struct({
      worktreePath: Schema.NullOr(Schema.String),
      branch: Schema.NullOr(Schema.String),
    }),
  ),
};
const workerCommands = [
  "prepared-run.progress",
  "prepared-run.release",
  "prepared-run.fail",
] as const;
type ServerFields<Fields extends Schema.Struct.Fields> = Struct.Assign<
  Fields,
  Fields extends { readonly type: Schema.Literal<(typeof workerCommands)[number]> }
    ? typeof legacyInputs & typeof preparationInputs
    : typeof legacyInputs
>;
interface WithServerInputs extends Struct.Lambda {
  <const Fields extends Schema.Struct.Fields & { readonly type: Schema.Literal<string> }>(
    member: Schema.Struct<Fields>,
  ): Schema.Struct<ServerFields<Fields>>;
  readonly "~lambda.out": this["~lambda.in"] extends Schema.Struct<infer Fields>
    ? Schema.Struct<ServerFields<Fields>>
    : never;
}
const withServerInputs = Struct.lambda<WithServerInputs>((member) => {
  const worker = workerCommands.some((type) => type === member.fields.type.literal);
  const extra = worker ? { ...legacyInputs, ...preparationInputs } : legacyInputs;
  return member.mapFields((fields) => Struct.assign(fields, extra), { unsafePreserveChecks: true });
});
// Extend every public member while keeping its checks and discriminated field types.
const publicServerCommand = OrchestrationV2Command.mapMembers(
  Tuple.map(withServerInputs),
) satisfies Schema.Constraint & { readonly Type: OrchestrationV2ServerCommand };
type ServerCommandCoverage<
  A extends typeof publicServerCommand.Type | typeof internalCommand.Type,
> = A;
type CheckoutCommand =
  | ServerCommandCoverage<OrchestrationV2ServerCommand>
  | ImportedHistoryStart
  | typeof SelfConfigurationCommand.Type
  | typeof PrivateDeleteCommand.Type;
const CheckoutCommand = Schema.Union([
  publicServerCommand,
  internalCommand,
  ImportedHistoryStart,
  SelfConfigurationCommand,
  PrivateDeleteCommand,
]);
const decodeFullCommand = Schema.decodeUnknownEffect(CheckoutCommand, {
  onExcessProperty: "error",
});
const encodeFullCommand = Schema.encodeEffect(CheckoutCommand);
// Only TurnItemPositionStore's assigned ordinal may differ. Every other byte of
// the schema-encoded ordered plan is authority-bearing, including extra effects.
const events = (input: readonly OrchestrationV2DomainEvent[], authority: boolean) =>
  input.map((event) => {
    // Match the persisted contract defaults before comparing complete plans.
    const encoded = encodeEvent(decodeEvent(encodeEvent(event)));
    return authority && encoded.type === "turn-item.updated"
      ? { ...encoded, payload: { ...encoded.payload, ordinal: 0 } }
      : encoded;
  });
const effects = (input: readonly PendingOrchestrationEffectV2[]) =>
  input.map((effect) => ({
    id: effect.id,
    commandId: effect.commandId,
    threadId: effect.threadId,
    payload:
      effect.nativeCreationExecutionReference === undefined
        ? encodeRequest(effect.request)
        : encodeNative({
            request: effect.request,
            nativeCreationExecutionReference: effect.nativeCreationExecutionReference,
          }),
    availableAt: effect.availableAt === undefined ? null : DateTime.formatIso(effect.availableAt),
  }));
export const planDigests = (plan: {
  readonly events: readonly OrchestrationV2DomainEvent[];
  readonly effects: readonly PendingOrchestrationEffectV2[];
}) => ({
  authority: digest({ events: events(plan.events, true), effects: effects(plan.effects) }),
  actual: digest({ events: events(plan.events, false), effects: effects(plan.effects) }),
});
const decodedJson = (value: unknown): unknown => {
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (Array.isArray(value)) return value.map(decodedJson);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, decodedJson(field)]),
    );
  return value;
};
export const decodedCommand = Effect.fn("CheckoutPreparationSchema.decodedCommand")(
  function* (input: unknown) {
    const command = yield* decodeFullCommand(input);
    // Wire compatibility fallbacks may normalize legacy or unknown nested values.
    // This seam receives decoded server input; normalization cannot erase identity.
    if (digest(decodedJson(input)) !== digest(decodedJson(command)))
      return yield* new CheckoutError({ reason: "identity" });
    return {
      command: command satisfies CheckoutCommand,
      digest: digest(decodedJson(yield* encodeFullCommand(command))),
    };
  },
  Effect.mapError((cause) => new CheckoutError({ reason: "identity", cause })),
);
