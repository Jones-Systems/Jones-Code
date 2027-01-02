import {
  DEFAULT_PROVIDER_FAILURE_MESSAGE,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import { appFailureCodeFromCause } from "../orchestration/appFailureReason.ts";
import { startFailureDiagnosticCode } from "./startFailureDiagnostics.ts";

export const UNCONFIRMED_START_MESSAGE =
  "T3 Code could not start this turn, and could not confirm whether the message reached the agent. Look for new activity in this thread before you send it again.";

// Some Effect tagged errors have blank messages. Use a reviewed diagnostic
// for runtime refusals and retain the authored start error for other causes.
export function startFailureCauseMessage(error: Error, nestedCause: unknown): string {
  if (nestedCause instanceof Error && nestedCause.message.trim() !== "") {
    return nestedCause.message;
  }
  if (typeof nestedCause === "string" && nestedCause.trim() !== "") return nestedCause;
  const reason = startFailureDiagnosticCode(nestedCause);
  switch (reason) {
    case undefined:
      return error.message;
    case "runtime_use_workspace_alias":
      return "The provider cannot open the workspace through a symbolic link.";
    case "runtime_use_conflicting_deletion":
      return "Workspace deletion is in progress or still unresolved.";
    case "runtime_use_unavailable":
      return "The provider could not verify that the workspace is safe to use.";
    default:
      return `A runtime safety check blocked provider startup (${reason}).`;
  }
}

/**
 * A start that ran out of attempts. One of them may have reached the agent, so without a known
 * reason the text says that much and does not invite a second send.
 */
export function unstartedFailure(message: string | undefined, cause: unknown) {
  const error = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  const failure = makeProviderFailure({
    cause: error,
    message,
    code: startFailureDiagnosticCode(error) ?? appFailureCodeFromCause(error),
  });
  return failure.message === DEFAULT_PROVIDER_FAILURE_MESSAGE
    ? { ...failure, message: UNCONFIRMED_START_MESSAGE }
    : failure;
}
