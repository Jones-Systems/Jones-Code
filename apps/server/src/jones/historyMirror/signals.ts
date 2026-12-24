import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

export type HistoryMirrorSignal =
  /** A linked peer answered: catch up now instead of waiting out the backoff. */
  | { readonly _tag: "reachable"; readonly environmentId: EnvironmentId }
  /** The link is gone: purge what it gave this environment. */
  | { readonly _tag: "unlinked"; readonly environmentId: EnvironmentId };

/**
 * Peer-link events the history mirror reacts to. PeerLinks publishes when present; the mirror
 * worker consumes. Publishing never blocks or fails the link operation.
 */
export class HistoryMirrorSignals extends Context.Service<
  HistoryMirrorSignals,
  {
    readonly publish: (signal: HistoryMirrorSignal) => Effect.Effect<void>;
    readonly queue: Queue.Dequeue<HistoryMirrorSignal>;
  }
>()("t3/jones/historyMirror/signals/HistoryMirrorSignals") {}

export const layer = Layer.effect(
  HistoryMirrorSignals,
  Effect.gen(function* () {
    const queue = yield* Queue.sliding<HistoryMirrorSignal>(256);
    return HistoryMirrorSignals.of({
      publish: Effect.fn("HistoryMirrorSignals.publish")(function* (signal) {
        yield* Queue.offer(queue, signal);
      }),
      queue,
    });
  }),
);
