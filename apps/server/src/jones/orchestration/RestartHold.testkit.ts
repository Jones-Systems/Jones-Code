import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as RestartPreparation from "./RestartPreparation.ts";

/** A restart hold a test opens and closes, which refuses a start before any session opens for it. */
export const makeRestartHold = Effect.fn("test.makeRestartHold")(function* () {
  const refused = yield* Queue.unbounded<void>();
  const listeners = new Set<(threadId: ThreadId) => void>();
  const state = { closed: false, refused };
  return {
    state,
    /** Opens the hold and says so, as proof about the old runtime does. */
    release: (threadId: ThreadId) => {
      state.closed = false;
      for (const listener of listeners) listener(threadId);
    },
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- A real restart hold needs a second server process; only these reads matter.
    layer: Layer.mock(RestartPreparation.RestartPreparation)({
      assertThreadOpen: (threadId) =>
        Effect.suspend(() =>
          state.closed
            ? Queue.offer(refused, undefined).pipe(
                Effect.andThen(
                  new RestartPreparation.RestartThreadHeld({ threadId, stage: "detach" }),
                ),
              )
            : Effect.void,
        ),
      captureHeldRuntimeStop: () => Effect.succeed(null),
      resolveAfterTeardown: () => Effect.void,
      subscribeHoldReleased: (listener) => Effect.sync(() => void listeners.add(listener)),
    }),
  };
});
