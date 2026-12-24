import { describe, expect, it } from "vite-plus/test";

import { BrowserControlInterrupted, SessionControl } from "../../preview/SessionControl.ts";
import { makeTabHandoff } from "./TabHandoff.ts";

describe("SessionControl.inherit", () => {
  it("drops work the ended session still had queued and drains what it was running", async () => {
    const control = new SessionControl("ended");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.agent("ended", async () => {
      started.resolve();
      await finish.promise;
      events.push("ended finished");
    });
    await started.promise;
    const queued = expect(control.agent("ended", async () => events.push("stale"))).rejects.toThrow(
      BrowserControlInterrupted,
    );
    expect(control.inherit("ended", "current")).toBe(true);
    const next = control.agent("current", async () => events.push("current"));
    finish.resolve();
    await Promise.all([running, queued, next]);
    expect(events).toEqual(["ended finished", "current"]);
  });

  it("never passes a tab on while a person has control, from a stale owner, or once closed", async () => {
    const control = new SessionControl("ended");
    await control.take("viewer");
    expect(control.inherit("ended", "current")).toBe(false);
    await control.release("viewer");
    expect(control.inherit("someone else", "current")).toBe(false);
    expect(control.agentId).toBe("ended");
    await control.close();
    expect(control.inherit("ended", "current")).toBe(false);
  });
});

describe("assertSeen", () => {
  it("asks for a new snapshot after every change of hands, and only then", async () => {
    const handoff = makeTabHandoff();
    const control = new SessionControl("agent");
    const refused = () => expect(() => handoff.assertSeen(control, "agent")).toThrow();
    handoff.assertSeen(control, "agent");
    await control.take("viewer");
    // The person can keep typing after this snapshot.
    handoff.saw(control, "agent", control.generation);
    await control.release("viewer");
    refused();
    handoff.saw(control, "agent", control.generation);
    handoff.assertSeen(control, "agent");
    expect(() => handoff.assertSeen(control, "another agent")).toThrow();
    await control.take("viewer");
    await control.release("viewer");
    refused();
  });
});
