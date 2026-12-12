import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import { backoffDelayMillis } from "./shared.ts";

export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.forever.pipe(
        // Jitter after capping so old followers do not synchronize at five minutes.
        Schedule.modifyDelay(({ attempt }) =>
          Random.nextBetween(0.8, 1).pipe(
            Effect.map((jitter) => Math.round(backoffDelayMillis(attempt, 1) * jitter)),
          ),
        ),
      ),
  },
);
