import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import * as Story from "../../testkit/story/Story.ts";

describe("Jones: waiting alerts on iPhone", () => {
  const story = Story.make({ name: "jones-waiting-alerts" });
  const box = Story.Host.ref("env-waiting");
  const phone = (pushToken: string) => Story.Device.ios("ios-waiting", { pushToken });
  const ask = (seconds: number) =>
    Story.Host.publishActivity(box, "thread-1", {
      phase: "waiting_for_input",
      updatedAt: DateTime.formatIso(
        DateTime.makeUnsafe(Story.DEFAULT_START_TIME + seconds * 1_000),
      ),
    });
  const expectPushes = (label: string, expected: ReadonlyArray<string>) =>
    Story.expect(label, ({ ctx }) => {
      expect(ctx.http.apnsRequests.map((request) => request.url.split("/").at(-1))).toEqual(
        expected,
      );
    });

  it.effect("rings once for a wait its computer publishes again after a restart", () => {
    const alice = Story.User.ref("user_waiting");
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone("push-1")),
      Story.ok(),
      Story.External.clearRecorded("apns"),

      ask(0),
      Story.ok(),
      Story.drainApns(),
      expectPushes("the question rings", ["push-1"]),

      Story.advance("1 minute"),
      ask(0),
      Story.ok(),
      Story.drainApns(),
      expectPushes("the same question stays silent", ["push-1"]),

      ask(30),
      Story.ok(),
      Story.drainApns(),
      expectPushes("the next question rings", ["push-1", "push-1"]),
    );
  });

  it.effect("still rings for a wait whose first alert never reached the phone", () => {
    const alice = Story.User.ref("user_waiting_retry");
    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone("push-old")),
      Story.ok(),
      Story.External.clearRecorded("apns"),

      // The phone gets a new push token while the alert is queued.
      ask(0),
      Story.ok(),
      Story.User.registerDevice(alice, phone("push-new")),
      Story.ok(),
      Story.drainApns(),
      expectPushes("the alert for the old token is skipped", []),

      // Apple refuses the next try.
      Story.External.setApnsResponder(
        () => new Response('{"reason":"ServiceUnavailable"}', { status: 503 }),
      ),
      ask(0),
      Story.ok(),
      Story.drainApns(),
      Story.External.setApnsResponder(undefined),
      expectPushes("the refused alert was tried", ["push-new"]),

      ask(0),
      Story.ok(),
      Story.drainApns(),
      expectPushes("the question rings", ["push-new", "push-new"]),

      ask(0),
      Story.ok(),
      Story.drainApns(),
      expectPushes("and only once", ["push-new", "push-new"]),
    );
  });
});
