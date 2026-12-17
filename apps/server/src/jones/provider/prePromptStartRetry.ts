import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import {
  classifyStartRefusal,
  isTransientPrePromptStartRefusal,
} from "@t3tools/provider-core/server/jones/startRefusal";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { findEffectClaimLost } from "../workspaceLifecycle/ActiveEffectClaim.ts";

export const PRE_PROMPT_START_RETRY_DELAY = Duration.seconds(2);

/**
 * Starts the same attempt once more, reusing its input (no new dispatch or command), when the
 * adapter proved nothing was prompted and the cause clears within seconds. After the delay,
 * `stillCurrent` must confirm the attempt still runs, no Stop reached it, and admission holds:
 * `false` returns the original refusal; a failed check returns its own error.
 */
export const retryPrePromptStartRefusalOnce = <A, E, R, E2, R2>(
  start: Effect.Effect<A, E, R>,
  options: {
    readonly stillCurrent: Effect.Effect<boolean, E2, R2>;
    /** A required native session is in scope; never retry into a new process. */
    readonly guarded: boolean;
    readonly delay?: Duration.Input;
  },
): Effect.Effect<A, E | E2, R | R2> =>
  start.pipe(
    Effect.catchIf(
      (error) =>
        isTransientPrePromptStartRefusal(error, { guarded: options.guarded }) &&
        findEffectClaimLost(error) === undefined &&
        findProviderControlOutcomeUnknown(error) === undefined,
      (error) =>
        Effect.logWarning("Retrying a provider turn start refused before its prompt", {
          refusal: classifyStartRefusal(error)?.kind,
        }).pipe(
          Effect.andThen(Effect.sleep(options.delay ?? PRE_PROMPT_START_RETRY_DELAY)),
          Effect.andThen(options.stillCurrent),
          Effect.flatMap((current): Effect.Effect<A, E | E2, R> =>
            current ? start : Effect.fail(error),
          ),
        ),
    ),
  );
