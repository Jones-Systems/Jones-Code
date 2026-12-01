import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import { classifyStartRefusal } from "@t3tools/provider-core/server/jones/startRefusal";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { findEffectClaimLost } from "../workspaceLifecycle/ActiveEffectClaim.ts";

export const PRE_PROMPT_START_RETRY_DELAY = Duration.seconds(2);

/**
 * Starts the same attempt once more, reusing its input (no new dispatch or command), when the
 * adapter proved nothing was prompted and the cause clears within seconds. `stillCurrent` runs
 * after the delay; a stop interrupts the sleep or fails it, and the original error is returned.
 */
export const retryPrePromptStartRefusalOnce = <A, E, R, E2, R2>(
  start: Effect.Effect<A, E, R>,
  options: {
    readonly stillCurrent: Effect.Effect<boolean, E2, R2>;
    readonly delay?: Duration.Input;
  },
): Effect.Effect<A, E, R | R2> =>
  start.pipe(
    Effect.catch((error) => {
      const refusal = classifyStartRefusal(error);
      if (
        refusal === undefined ||
        !refusal.prePrompt ||
        !refusal.transient ||
        findEffectClaimLost(error) !== undefined ||
        findProviderControlOutcomeUnknown(error) !== undefined
      ) {
        return Effect.fail(error);
      }
      return Effect.logWarning("Retrying a provider turn start refused before its prompt", {
        refusal: refusal.kind,
      }).pipe(
        Effect.andThen(Effect.sleep(options.delay ?? PRE_PROMPT_START_RETRY_DELAY)),
        Effect.andThen(options.stillCurrent.pipe(Effect.orElseSucceed(() => false))),
        Effect.flatMap((current) => (current ? start : Effect.fail(error))),
      );
    }),
  );
