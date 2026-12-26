import type { AttentionInboxError } from "@t3tools/contracts/jones/attentionInbox";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { makeGuardedRead } from "./guardedRead.ts";

/**
 * Changes this close together become one read, and a change no read has seen is tried again this
 * often. Trying costs no SQL while an earlier read is still running or the pause lasts.
 */
const BATCH_WINDOW = Duration.millis(500);

/**
 * A guarded read that remembers what it has not seen yet. A read sees only what was there when it
 * began, so a change reported later stays outstanding even if that read succeeds, and a failed
 * read leaves what it was to see outstanding. `read` keeps its own result, however late it ends.
 */
export const makeTrackedRead = Effect.fnUntraced(function* (options: {
  readonly name: string;
  readonly read: Effect.Effect<void, AttentionInboxError>;
}) {
  const wake = yield* Queue.sliding<void>(1);
  /** The newest read that succeeded began before something it should have seen. */
  let outstanding = false;
  /** No read at all has begun since the last change. */
  let untried = false;

  const get = yield* makeGuardedRead({
    name: options.name,
    minAgeMillis: 0,
    read: Effect.suspend(() => {
      outstanding = false;
      untried = false;
      return options.read.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) return;
            outstanding = true;
            Queue.offerUnsafe(wake, undefined);
          }),
        ),
      );
    }),
  });

  const waitAndRead = Effect.fnUntraced(function* (dueAt: () => number) {
    const wait = outstanding
      ? BATCH_WINDOW
      : Duration.millis(Math.max(0, dueAt() - (yield* Clock.currentTimeMillis)));
    const woken = yield* Queue.take(wake).pipe(Effect.timeoutOption(wait));
    if (Option.isSome(woken)) yield* Effect.sleep(BATCH_WINDOW);
    if ((yield* Clock.currentTimeMillis) >= dueAt()) outstanding = true;
    // A failure is already logged, and still outstanding.
    if (outstanding) yield* Effect.ignore(get(untried ? "changed" : "periodic"));
  });

  return {
    /** Reports a change. */
    changed: () => {
      outstanding = true;
      untried = true;
      Queue.offerUnsafe(wake, undefined);
    },
    /** Reads because someone asked, and fails when there is no answer in time. */
    request: get("explicit"),
    /**
     * Reads after each change and whenever `dueAt` passes. A change is tried at once, even during
     * the pause after slow or failed reads; a routine read or a second try waits the pause out.
     */
    follow: (dueAt: () => number): Effect.Effect<never> =>
      Effect.suspend(() => waitAndRead(dueAt)).pipe(backgroundRead, Effect.forever),
  };
});
