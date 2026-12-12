import type { RemoteEnvironmentAuthError } from "../../authorization/remote.ts";
import type { ConnectionAttemptError } from "../../connection/model.ts";

// Older hosts report an invalid credential without a specific session reason.
export function shouldRenewRelayToken(error: RemoteEnvironmentAuthError | ConnectionAttemptError) {
  return (
    error._tag === "EnvironmentAuthInvalidError" &&
    error.reason === "invalid_credential" &&
    error.credentialFailureReason !== "session_revoked" &&
    error.dpopFailureReason === undefined
  );
}
