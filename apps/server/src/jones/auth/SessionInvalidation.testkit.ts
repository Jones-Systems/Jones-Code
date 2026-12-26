import * as Effect from "effect/Effect";
import type { SessionStore } from "../../auth/SessionStore.ts";

/** Synthetic sessions start valid. Both APIs wait on the same fixture's revocation signal. */
export function mockSessionInvalidation(
  awaitInvalidation: SessionStore["Service"]["awaitInvalidation"] = () => Effect.never,
): Pick<SessionStore["Service"], "watchInvalidation" | "awaitInvalidation"> {
  return {
    awaitInvalidation,
    watchInvalidation: (sessionId, proofKeyThumbprint) =>
      Effect.succeed({
        admit: Effect.succeed(true),
        wait: awaitInvalidation(sessionId, proofKeyThumbprint),
      }),
  };
}
