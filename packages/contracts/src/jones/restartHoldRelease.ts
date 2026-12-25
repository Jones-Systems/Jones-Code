import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { RunId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** `failure.code` on the "Provider restart is held" error, so clients never match its title. */
export const PROVIDER_RESTART_HELD_FAILURE_CODE = "provider_restart_held";

export const StartWithoutRestartProofInput = Schema.Struct({
  threadId: ThreadId,
  /** The refused run whose message is waiting. */
  runId: RunId,
  /** The hold the person confirmed, or null to ask whether one is still there. */
  holdId: Schema.NullOr(TrimmedNonEmptyString),
});
export type StartWithoutRestartProofInput = typeof StartWithoutRestartProofInput.Type;

export const StartWithoutRestartProofResult = Schema.Union([
  /** The waiting message was sent. Repeating the request never sends it again. */
  Schema.Struct({ status: Schema.Literal("started") }),
  /** Nothing proves that the previous agent stopped. Nothing was sent or released. */
  Schema.Struct({ status: Schema.Literal("held"), holdId: TrimmedNonEmptyString }),
]);
export type StartWithoutRestartProofResult = typeof StartWithoutRestartProofResult.Type;

const MESSAGES = {
  owner_only:
    "Only a person signed in to Jones Code can start without this proof. If that is you, pair this device again with a new link from Settings → Sharing & access or `t3 auth pairing create`.",
  hold_changed: "The restart hold changed. Nothing was sent. Try again to see what holds it now.",
  run_replaced:
    "This is no longer the thread's latest held message. Send a new message to continue.",
  message_not_resendable: "This message was not typed by a person. Send a new message to continue.",
  unavailable: "The message could not be sent. Try again, or send a new message.",
} as const;

export class StartWithoutRestartProofError extends Schema.TaggedError<StartWithoutRestartProofError>()(
  "StartWithoutRestartProofError",
  {
    code: Schema.Literals([
      "owner_only",
      "hold_changed",
      "run_replaced",
      "message_not_resendable",
      "unavailable",
    ]),
  },
) {
  override get message(): string {
    return MESSAGES[this.code];
  }
}

export const StartWithoutRestartProofRpc = Rpc.make("restartHold.startWithoutProof", {
  payload: StartWithoutRestartProofInput,
  success: StartWithoutRestartProofResult,
  error: Schema.Union([StartWithoutRestartProofError, EnvironmentAuthorizationError]),
});
