import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import * as Story from "../../testkit/story/Story.ts";

describe("Jones: waiting alerts on iPhone", () => {
  const story = Story.make({ name: "jones-waiting-alerts" });

  it.effect("rings once for a wait its computer publishes again after a restart", () => {
    const alice = Story.User.ref("user_waiting");
    const box = Story.Host.ref("env-waiting");
    const phone = Story.Device.ios("ios-waiting", { pushToken: "push-waiting" });
    const askedAt = (seconds: number) =>
      DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME + seconds * 1_000));
    const ask = (at: string) =>
      Story.Host.publishActivity(box, "thread-1", { phase: "waiting_for_input", updatedAt: at });
    const expectRings = (label: string, count: number) =>
      Story.expect(label, ({ ctx }) => {
        expect(
          ctx.http.apnsRequests.filter((request) => request.url.includes("push-waiting")),
        ).toHaveLength(count);
      });

    return story(
      Story.User.link(alice, box, { managedTunnelsEnabled: false }),
      Story.User.registerDevice(alice, phone),
      Story.ok(),
      Story.External.clearRecorded("apns"),

      ask(askedAt(0)),
      Story.ok(),
      Story.drainApns(),
      expectRings("the question rings", 1),

      Story.advance("1 minute"),
      ask(askedAt(0)),
      Story.ok(),
      Story.drainApns(),
      expectRings("the same question stays silent", 1),

      ask(askedAt(30)),
      Story.ok(),
      Story.drainApns(),
      expectRings("the next question rings", 2),
    );
  });
});
