import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OpenCodeRuntimeError } from "../OpenCodeRuntime.ts";

export class OpenCodeReconnectDeadlineError extends Schema.TaggedError<OpenCodeReconnectDeadlineError>()(
  "OpenCodeReconnectDeadlineError",
  {},
) {
  override get message() {
    return "The OpenCode server did not respond in time to recover the event stream.";
  }
}

export const isOpenCodeReconnectDeadlineError = Schema.is(OpenCodeReconnectDeadlineError);

export const withOwnedReconnectDeadline = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  retire: Effect.Effect<void, OpenCodeRuntimeError> | undefined,
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      // Owned recovery can legitimately spend several minutes on history reads or transient retries.
      duration: "5 minutes",
      orElse: () =>
        (retire ?? Effect.void).pipe(
          Effect.ignore({ log: true }),
          Effect.andThen(Effect.fail(new OpenCodeReconnectDeadlineError())),
        ),
    }),
  );
