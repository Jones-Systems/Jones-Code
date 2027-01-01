import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type { KeyedLock } from "@t3tools/shared/KeyedLock";
import { makeKeyedRetry, readRetry } from "../orchestration/SubscriberSupervision.ts";
import { StartAdmissionUnavailable, type Probe } from "./Probe.ts";
import type { ArmedHold } from "./model.ts";
import type { StartRefusals } from "./Store.ts";

const PAGE_SIZE = 100;

/**
 * Releases refused deliveries that an accepted start has armed. A hold stays armed, with the
 * start that armed it, until the gates are known to be open or closed.
 */
export const make = Effect.fn("ArmedRelease.make")(function* <E>(input: {
  readonly refusals: StartRefusals["Service"];
  readonly probe: Probe["Service"];
  readonly withLock: KeyedLock<ThreadId>["withLock"];
  readonly offer: (threadId: ThreadId, parentRunId: RunId) => Effect.Effect<void, E>;
}) {
  const { refusals, probe, withLock } = input;
  const retries = yield* makeKeyedRetry<string>("Refused delivery remains held; retrying");
  // The hold no longer records the offer once it is consumed, so a failed offer retries itself.
  const offer = (hold: ArmedHold) => input.offer(hold.threadId, hold.parentRunId);
  const release = Effect.fn("ArmedRelease.release")(function* (hold: ArmedHold) {
    const admission = yield* probe.check(hold.threadId);
    if (admission === "unavailable")
      return yield* new StartAdmissionUnavailable({ threadId: hold.threadId });
    if (!(yield* refusals.finishArming(hold, admission === "open"))) return;
    yield* offer(hold).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Released delivery was not offered; retrying", {
          threadId: hold.threadId,
          cause,
        }).pipe(
          Effect.andThen(
            retries.schedule(`offer:${hold.releaseEventId}`, withLock(hold.threadId, offer(hold))),
          ),
        ),
      ),
    );
  });
  const attempt = <A>(key: string, threadId: ThreadId, work: Effect.Effect<void, A>) => {
    const locked = withLock(threadId, work);
    return locked.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Refused delivery remains held", { threadId, cause }).pipe(
          Effect.andThen(retries.schedule(key, locked)),
        ),
      ),
    );
  };
  const onAcceptedStart = Effect.fn("ArmedRelease.onAcceptedStart")(
    (stored: OrchestrationV2StoredEvent) =>
      attempt(
        stored.event.id,
        stored.event.threadId,
        Effect.flatMap(refusals.armedBy(stored), (holds) =>
          Effect.forEach(holds, release, { discard: true }),
        ),
      ),
  );
  /** Releases holds armed before a restart, whose start event is never delivered again. */
  const recover = Effect.fn("ArmedRelease.recover")(function* () {
    let after = 0;
    while (true) {
      const holds = yield* refusals
        .listArmed(after, PAGE_SIZE)
        .pipe(Effect.retry(readRetry), Effect.orDie);
      for (const hold of holds) yield* attempt(hold.releaseEventId, hold.threadId, release(hold));
      if (holds.length < PAGE_SIZE) return;
      after = holds.at(-1)!.releaseSequence;
    }
  });
  return { onAcceptedStart, recover };
});
