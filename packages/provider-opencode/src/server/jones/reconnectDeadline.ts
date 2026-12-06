import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OpenCodeReconnectDeadlineError extends Schema.TaggedError<OpenCodeReconnectDeadlineError>()(
  "OpenCodeReconnectDeadlineError",
  {},
) {
  override get message() {
    return "The OpenCode server did not respond in time to recover the event stream.";
  }
}

export const isOpenCodeReconnectDeadlineError = Schema.is(OpenCodeReconnectDeadlineError);

export const withOwnedReconnectDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new OpenCodeReconnectDeadlineError()),
    }),
  );
