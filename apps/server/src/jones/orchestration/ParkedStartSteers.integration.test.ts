import { assert, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { makeSqlFault } from "../testing/SqlFaults.testkit.ts";
import { makeRestartHold } from "./RestartHold.testkit.ts";

const thread = Thread.ref("parked");

/** Pi takes the steer, and its turn can still end before the agent reads it. */
const piKeepsSteer = (text: string) => [
  Story.when(Thread.steer(thread, text)),
  Story.call(Provider.steerTurn, { threadId: thread, text }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
];
/** Runs plain code between two steps. */
const then = (run: () => void) => Story.projection(thread, run);

/** The ending reads its steers three times before it leaves the rest to its retry. */
const makeEndingFault = makeSqlFault(
  (_query, parameters) =>
    parameters.includes('["user_message","notification"]') &&
    parameters.includes('["pending","completed","cancelled"]'),
);

it.effect(
  "a steer returned by a repeated run ending follows the parked start, without Resume",
  () =>
    Effect.gen(function* () {
      const hold = yield* makeRestartHold();
      const fault = yield* makeEndingFault;
      const story = Story.make({
        name: "parked-returned-steer",
        providers: { pi: {} },
        restartPreparationLayer: hold.layer,
      });
      yield* story(
        Story.runningTurn(thread, "first"),
        piKeepsSteer("check the invoice"),
        then(() => void (fault.state.remaining = 3)),
        Story.emit(Provider.turnCompleted(thread)),
        then(() => {
          assert.equal(fault.state.remaining, 0);
          hold.state.closed = true;
        }),
        Story.when(Thread.send(thread, "second")),
        Story.runs(thread, ["completed", "queued:held"]),
        Story.advance("1 second"),
        Story.runs(thread, ["completed", "queued:held", "queued:held"]),
        then(() => hold.release(thread)),
        Story.advance("5 seconds"),
        Story.turnStarts(thread, "second"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "check the invoice"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "completed", "completed"]),
        Story.projection(thread, ({ turnItems }) =>
          assert.isFalse(turnItems.some((item) => item.type === "system_notice")),
        ),
      ).pipe(Effect.provide(fault.layer));
    }),
);

it.effect("an unread steer of a schedule that ran during the wait follows the parked start", () =>
  Effect.gen(function* () {
    const hold = yield* makeRestartHold();
    const story = Story.make({
      name: "parked-schedule-steer",
      providers: { pi: {} },
      restartPreparationLayer: hold.layer,
    });
    hold.state.closed = true;
    yield* story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "first")),
      Story.runs(thread, ["queued:held"]),
      then(() => void (hold.state.closed = false)),
      // A schedule does not wait behind a parked message.
      Story.when(
        Thread.send(thread, "daily check", {
          scheduledTaskId: ScheduledTaskId.make("scheduled-task:daily"),
        }),
      ),
      Story.turnStarts(thread),
      piKeepsSteer("check the invoice"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["queued:held", "completed", "queued:held"]),
      Story.advance("1 minute"),
      Story.turnStarts(thread, "first"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "check the invoice"),
      Story.emit(Provider.turnCompleted(thread)),
    );
  }),
);

it.effect.each(["at once", "by the repeated ending"] as const)(
  "the steer of a run that failed during the wait needs Resume, returned %s",
  (returned) =>
    Effect.gen(function* () {
      const hold = yield* makeRestartHold();
      const fault = yield* makeEndingFault;
      const story = Story.make({
        name: "parked-failed-schedule-steer",
        providers: { pi: {} },
        restartPreparationLayer: hold.layer,
      });
      hold.state.closed = true;
      yield* story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "first")),
        then(() => void (hold.state.closed = false)),
        Story.when(
          Thread.send(thread, "daily check", {
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:daily"),
          }),
        ),
        Story.turnStarts(thread),
        piKeepsSteer("check the invoice"),
        then(() => void (fault.state.remaining = returned === "at once" ? 0 : 3)),
        Story.emit(
          Provider.turnFailed(thread, { class: "provider_error", message: "The provider failed" }),
        ),
        then(() => assert.equal(fault.state.remaining, 0)),
        Story.advance("1 second"),
        Story.runs(thread, ["queued:held", "failed", "queued:held"]),
        // The parked message still starts by itself, and takes no work the failure holds.
        Story.advance("1 minute"),
        Story.turnStarts(thread, "first"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("1 minute"),
        Story.runs(thread, ["failed", "queued:held", "completed"]),
      ).pipe(Effect.provide(fault.layer));
    }),
);

it.effect("steers sent before their run parked start after it, once and without a notice", () =>
  Effect.gen(function* () {
    const hold = yield* makeRestartHold();
    const story = Story.make({
      name: "parked-own-steers",
      providers: { pi: {} },
      restartPreparationLayer: hold.layer,
    });
    hold.state.closed = true;
    yield* story(
      Story.when(Thread.create(thread)),
      // The steer arrives while "first" is starting, before its start is refused.
      Story.when(Thread.send(thread, "first"), Thread.steer(thread, "check the invoice")),
      Story.projection(thread, ({ runs, turnItems }) => {
        assert.deepEqual(
          runs.map((run) => [run.status, run.queueHeld]),
          [
            ["queued", true],
            ["queued", true],
          ],
        );
        assert.equal(runs[1]?.steerWhenReadyRunId, runs[0]?.id);
        assert.isFalse(
          turnItems.some((item) => item.type === "user_message" && item.inputIntent === "steer"),
        );
      }),
      then(() => hold.release(thread)),
      Story.advance("5 seconds"),
      Story.turnStarts(thread, "first"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "check the invoice" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(thread)),
      Story.projection(thread, ({ turnItems }) =>
        assert.isFalse(turnItems.some((item) => item.type === "system_notice")),
      ),
    );
  }),
);
