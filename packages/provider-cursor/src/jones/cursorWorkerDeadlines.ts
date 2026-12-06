import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const SEND_REPLY_TIMEOUT = "60 seconds";
const RUN_SILENCE_TIMEOUT = Duration.toNanosUnsafe(Duration.minutes(10));

export class CursorWorkerTimeout extends Schema.TaggedError<CursorWorkerTimeout>()(
  "CursorWorkerTimeout",
  { phase: Schema.Literals(["send", "run"]) },
) {
  override get message() {
    return this.phase === "send"
      ? "The Cursor SDK worker did not acknowledge the send."
      : "The Cursor SDK worker stopped reporting run progress.";
  }
}

export const isCursorWorkerTimeout = Schema.is(CursorWorkerTimeout);

export const withSendReplyDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: SEND_REPLY_TIMEOUT,
      orElse: () => Effect.fail(new CursorWorkerTimeout({ phase: "send" })),
    }),
  );

export const makeRunSilence = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  let lastProgress = clock.currentTimeNanosUnsafe();
  return {
    progress: () => {
      lastProgress = clock.currentTimeNanosUnsafe();
    },
    untilSilent: Effect.fnUntraced(function* (terminalReceived: () => boolean) {
      // A terminal frame disarms the worker deadline while local callbacks drain.
      while (!terminalReceived()) {
        const remaining = RUN_SILENCE_TIMEOUT - (clock.currentTimeNanosUnsafe() - lastProgress);
        if (remaining <= 0n) {
          return yield* new CursorWorkerTimeout({ phase: "run" });
        }
        yield* Effect.sleep(Duration.nanos(remaining));
      }
      return yield* Effect.never;
    }),
  };
});
