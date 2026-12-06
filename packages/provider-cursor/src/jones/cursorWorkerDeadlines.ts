import type { InteractionUpdate } from "@cursor/sdk";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const SEND_REPLY_TIMEOUT = "60 seconds";
const RUN_SILENCE_TIMEOUT = Duration.toNanosUnsafe(Duration.minutes(10));
const FOREGROUND_TOOL_ALLOWANCE = Duration.toNanosUnsafe(Duration.minutes(15));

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
  const toolDeadlines = new Map<string, bigint>();
  return {
    progress: (update?: InteractionUpdate) => {
      lastProgress = clock.currentTimeNanosUnsafe();
      if (update?.type === "tool-call-started" && !toolDeadlines.has(update.callId)) {
        toolDeadlines.set(update.callId, lastProgress + FOREGROUND_TOOL_ALLOWANCE);
      } else if (update?.type === "tool-call-completed") {
        toolDeadlines.delete(update.callId);
      }
    },
    untilSilent: Effect.fnUntraced(function* (terminalReceived: () => boolean) {
      // A terminal frame disarms the worker deadline while local callbacks drain.
      while (!terminalReceived()) {
        // The process exit signal is watched separately while a foreground tool runs quietly.
        let deadline = lastProgress + RUN_SILENCE_TIMEOUT;
        for (const toolDeadline of toolDeadlines.values()) {
          if (toolDeadline > deadline) deadline = toolDeadline;
        }
        const remaining = deadline - clock.currentTimeNanosUnsafe();
        if (remaining <= 0n) {
          return yield* new CursorWorkerTimeout({ phase: "run" });
        }
        yield* Effect.sleep(Duration.nanos(remaining));
      }
      return yield* Effect.never;
    }),
  };
});
