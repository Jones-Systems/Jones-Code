import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../../orchestration-v2/story/Story.ts";

describe("Side chat with recent messages", () => {
  const story = Story.make({ name: "side-chat-digest", threadGroupsEnabled: true });

  it.effect("starts from recent excerpts at question time and leaves the parent running", () => {
    const parent = Thread.ref("digest-parent");
    const side = Thread.ref("digest-side");
    return story(
      Story.runningTurn(parent, "Explore the project"),
      Story.emit(Provider.assistantMessage(parent, "RECENT " + "x".repeat(400) + " OMIT_SUFFIX")),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "Keep going")),
      Story.turnStarts(parent, "Keep going"),
      Story.when(Thread.fork(parent, side, { sideChat: true, digestOnly: true })),
      Story.projection(side, ({ thread, runs }) => {
        assert.isTrue(thread.lineage.sideChat);
        assert.isNull(thread.forkedFrom);
        assert.isEmpty(runs);
      }),
      Story.emit(Provider.assistantMessage(parent, "NEW_SINCE_OPEN")),
      Story.when(Thread.queue(parent, "NOT_SENT_YET")),
      Story.when(Thread.send(side, "Draw a diagram")),
      Story.turnStarts(
        side,
        /^(?![\s\S]*(?:OMIT_SUFFIX|NOT_SENT_YET))[\s\S]*RECENT[\s\S]*NEW_SINCE_OPEN[\s\S]*t3_thread_read[\s\S]*Draw a diagram/,
      ),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextTransfers, contextHandoffs }) => {
        assert.equal(contextTransfers[0]?.resolution?.strategy, "portable_context");
        assert.lengthOf(contextHandoffs, 1);
        assert.equal(contextHandoffs[0]?.strategy, "manual_context");
      }),
      Story.runs(parent, ["completed", "running", "queued"]),
    );
  });

  it.effect("respects a fresh-context boundary when selecting recent excerpts", () => {
    const parent = Thread.ref("cleared-parent");
    const side = Thread.ref("cleared-side");
    return story(
      Story.runningTurn(parent, "OLD_CONTEXT"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "NEW_CONTEXT", { freshContext: true })),
      Story.turnStarts(parent, "NEW_CONTEXT"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, side, { sideChat: true, digestOnly: true })),
      Story.when(Thread.send(side, "Explain")),
      Story.turnStarts(side, /^(?![\s\S]*OLD_CONTEXT)[\s\S]*NEW_CONTEXT[\s\S]*Explain/),
    );
  });

  it.effect("rejects a digest source for a listed fork", () => {
    const parent = Thread.ref("listed-parent");
    const child = Thread.ref("listed-fork");
    return story(
      Story.runningTurn(parent, "Explore"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, child, { digestOnly: true })),
      Story.rejected("OrchestratorDispatchError", /No stable source run/),
    );
  });
});
