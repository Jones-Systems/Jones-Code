import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettlementOrigins from "./SettlementOrigins.ts";

/** The `ownerSelected` argument of `t3_thread_organize`. */
export const OwnerSelected = Schema.optional(Schema.Boolean);

/** Appended to the `t3_thread_organize` description. */
export const OWNER_SELECTED_GUIDANCE =
  "With settle, set ownerSelected only for other threads the user explicitly chose to settle, never for your own judgement or background cleanup. It hides their settled notices, so list what those threads leave unfinished together in your reply, as many lines as needed.";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Refuses `ownerSelected` anywhere except settling a thread other than the caller's own. */
export const assertOwnerSelectedAllowed = (input: {
  readonly ownerSelected?: boolean | undefined;
  readonly action: string;
  readonly byOwnAgent: boolean;
}): Effect.Effect<void, OrchestratorMcpFailure> => {
  if (input.ownerSelected !== true) return Effect.void;
  if (input.action !== "settle")
    return Effect.fail(invalid("ownerSelected applies only to action settle."));
  if (input.byOwnAgent)
    return Effect.fail(
      invalid("ownerSelected cannot settle the calling thread. Settle it without ownerSelected."),
    );
  return Effect.void;
};

/**
 * Marks an agent's settle as the owner's own choice, as the client socket marks a
 * manual one, so clients raise no notice for it. Call it before dispatch with the
 * command ID the settlement will carry. Recording failures are absorbed.
 */
export const recordOwnerSelectedSettle = Effect.fn("OwnerSelectedSettle.recordOwnerSelectedSettle")(
  function* (input: {
    readonly ownerSelected?: boolean | undefined;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  }) {
    if (input.ownerSelected !== true) return;
    const origins = yield* SettlementOrigins.SettlementOrigins;
    yield* origins.recordClientSettle({ commandId: input.commandId, threadId: input.threadId });
  },
);

// Older peers reject ownerSelected during parameter validation, before anything is settled.
const OWNER_SELECTED_REFUSAL =
  /^Invalid parameters for tool 't3_thread_organize': Unknown arguments? (?:"[^"]+", )*"ownerSelected"(?:, "[^"]+")*\. Accepted arguments: /;

const refusesOwnerSelected = (failure: OrchestratorMcpFailure) =>
  failure.code === "invalid_request" && OWNER_SELECTED_REFUSAL.test(failure.message);

/**
 * Forwards a call to a linked environment. When an older peer refuses
 * `ownerSelected`, the settle is sent again without it and its notice still shows.
 */
export const forwardOwnerSelected = <A>(
  toolName: string,
  params: unknown,
  send: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
): Effect.Effect<A, OrchestratorMcpFailure> => {
  if (
    toolName !== "t3_thread_organize" ||
    (params as { readonly ownerSelected?: boolean }).ownerSelected === undefined
  )
    return send(params);
  const { ownerSelected: _unsupported, ...rest } = params as Record<string, unknown>;
  return send(params).pipe(Effect.catchIf(refusesOwnerSelected, () => send(rest)));
};
