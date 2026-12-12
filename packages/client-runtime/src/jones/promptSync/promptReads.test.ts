import { describe, expect, it } from "vite-plus/test";
import {
  classifyPromptReadFailure,
  createPromptReads,
  LABEL_READ_INTERVAL_MS,
  PENDING_READ_INTERVAL_MS,
  RECENT_READ_INTERVAL_MS,
  REFUSED_LABEL_RETRY_MS,
  RELEASE_FOLLOW_UP_MS,
} from "./promptReads.ts";
import { ManualClock, ManualVisibility, scriptedSource, settle } from "./testClock.ts";

function answer(source: ReturnType<typeof scriptedSource<string>>, value: string) {
  for (const call of source.calls) call.resolve(value);
}

/** Advances one second at a time, answering every read of `answered` before each step. */
async function answerEachSecond(
  clock: ManualClock,
  answered: readonly ReturnType<typeof scriptedSource<string>>[],
  seconds: number,
) {
  for (let second = 0; second < seconds; second++) {
    for (const source of answered) answer(source, `t${second}`);
    await clock.advance(1_000);
  }
}

function reads() {
  const clock = new ManualClock();
  const visibility = new ManualVisibility();
  const sources = {
    pending: scriptedSource<string>(),
    recent: scriptedSource<string>(),
    registry: scriptedSource<string>(),
    workstreams: scriptedSource<string>(),
  };
  const created = createPromptReads(
    {
      pending: sources.pending.read,
      recent: sources.recent.read,
      registry: sources.registry.read,
      workstreams: sources.workstreams.read,
    },
    { clock, visibility },
  );
  return { clock, visibility, sources, reads: created };
}

describe("prompt reads", () => {
  it.each(["pending", "recent"] as const)(
    "withdraws %s on a late refusal unless a newer read succeeded",
    async (name) => {
      const { sources, reads: prompt } = reads();
      const lane = prompt[name];
      const { calls } = sources[name];
      const forbidden = { _tag: "VoiceReviewForbiddenError" };
      const initial = lane.read();
      calls[0]!.resolve("private text");
      await initial;

      const older = lane.refresh();
      await settle();
      const newer = lane.refresh();
      calls[2]!.reject(new Error("offline"));
      await expect(newer).rejects.toThrow("offline");
      expect(lane.getSnapshot().observation?.value).toBe("private text");
      calls[1]!.reject(forbidden);
      await expect(older).rejects.toBe(forbidden);
      expect(lane.getSnapshot().observation).toBeNull();
      const retry = lane.refresh();
      calls[3]!.reject(new Error("timeout"));
      await expect(retry).rejects.toThrow("timeout");
      expect(lane.getSnapshot().observation).toBeNull();

      const late = lane.read();
      const authorized = lane.refresh();
      calls[5]!.resolve("authorized text");
      await authorized;
      calls[4]!.reject(forbidden);
      await expect(late).rejects.toBe(forbidden);
      expect(lane.getSnapshot()).toMatchObject({
        observation: { value: "authorized text" },
        failure: null,
      });
    },
  );

  it.each(["pending", "recent"] as const)(
    "withdraws %s after refusal until a new read succeeds",
    async (name) => {
      const { sources, reads: prompt } = reads();
      const lane = prompt[name];
      const { calls } = sources[name];
      const initial = lane.read();
      calls[0]!.resolve("private text");
      await initial;
      expect(lane.getSnapshot().observation?.value).toBe("private text");
      for (const error of [{ _tag: "VoiceReviewForbiddenError" }, new Error("timeout")]) {
        const refresh = lane.refresh();
        calls.at(-1)!.reject(error);
        await expect(refresh).rejects.toBe(error);
        expect(lane.getSnapshot().observation).toBeNull();
      }
      const authorized = lane.read({ maxAgeMs: Infinity });
      calls.at(-1)!.resolve("authorized text");
      await authorized;
      expect(lane.getSnapshot().observation?.value).toBe("authorized text");
    },
  );

  it("treats only refusals as lasting", () => {
    expect(classifyPromptReadFailure({ _tag: "VoiceReviewNotConfiguredError" })).toBe("refused");
    expect(classifyPromptReadFailure({ _tag: "VoiceReviewForbiddenError" })).toBe("refused");
    expect(classifyPromptReadFailure({ _tag: "VoiceReviewNotFoundError" })).toBe("refused");
    expect(classifyPromptReadFailure({ _tag: "VoiceReviewUnavailableError" })).toBe("transient");
    expect(classifyPromptReadFailure({ _tag: "VoiceReviewNotDispatchedError" })).toBe("transient");
    expect(classifyPromptReadFailure(new Error("timeout"))).toBe("transient");
    expect(classifyPromptReadFailure(null)).toBe("transient");
  });

  it("reads each source on its own cadence", async () => {
    const { clock, sources, reads: prompt } = reads();
    for (const lane of [prompt.pending, prompt.recent, prompt.registry, prompt.workstreams])
      lane.subscribe(() => undefined);
    await answerEachSecond(clock, Object.values(sources), 30);
    // Reads at 0 s and every interval through 30 s.
    expect(sources.pending.calls).toHaveLength(30_000 / PENDING_READ_INTERVAL_MS + 1);
    expect(sources.recent.calls).toHaveLength(30_000 / RECENT_READ_INTERVAL_MS + 1);
    expect(sources.registry.calls).toHaveLength(30_000 / LABEL_READ_INTERVAL_MS + 1);
    expect(sources.workstreams.calls).toHaveLength(30_000 / LABEL_READ_INTERVAL_MS + 1);
  });

  it("keeps recent prompts flowing while the registry hangs", async () => {
    const { clock, sources, reads: prompt } = reads();
    prompt.recent.subscribe(() => undefined);
    prompt.registry.subscribe(() => undefined);
    // The registry never answers; recent prompts do.
    await answerEachSecond(clock, [sources.recent], 30);
    expect(sources.registry.calls).toHaveLength(1);
    expect(sources.recent.calls).toHaveLength(4);
    answer(sources.recent, "r");
    await settle();
    const released = prompt.followRelease();
    expect(sources.recent.calls).toHaveLength(5);
    sources.recent.calls[4]!.resolve("after release");
    await released;
    expect(prompt.recent.getSnapshot().observation?.value).toBe("after release");
    expect(prompt.registry.getSnapshot()).toMatchObject({ observation: null, reading: 1 });
  });

  it("does not retry a forbidden registry on every tick", async () => {
    const { clock, sources, reads: prompt } = reads();
    prompt.recent.subscribe(() => undefined);
    prompt.registry.subscribe(() => undefined);
    prompt.workstreams.subscribe(() => undefined);
    sources.registry.calls[0]!.reject({ _tag: "VoiceReviewForbiddenError" });
    sources.workstreams.calls[0]!.reject({ _tag: "VoiceReviewForbiddenError" });
    await answerEachSecond(clock, [sources.recent], 120);
    // Before: one read every 10 s (13 in two minutes). Now: one, then the long hold.
    expect(sources.registry.calls).toHaveLength(1);
    expect(sources.workstreams.calls).toHaveLength(1);
    expect(sources.recent.calls).toHaveLength(13);
    expect(prompt.registry.getSnapshot().failure?.kind).toBe("refused");
    await clock.advance(REFUSED_LABEL_RETRY_MS);
    expect(sources.registry.calls).toHaveLength(2);
  });

  it("follows a release with a bounded number of recent reads", async () => {
    const { clock, sources, reads: prompt } = reads();
    prompt.recent.subscribe(() => undefined);
    sources.recent.calls[0]!.resolve("before");
    await clock.advance(1_000);
    const released = prompt.followRelease();
    expect(sources.recent.calls).toHaveLength(2);
    sources.recent.calls[1]!.resolve("released");
    await released;
    let answered = 2;
    const answer = () => {
      for (const call of sources.recent.calls.slice(answered)) call.resolve("delivered");
      answered = sources.recent.calls.length;
    };
    for (const delay of RELEASE_FOLLOW_UP_MS) {
      await clock.advance(delay - (clock.now() - 1_000));
      answer();
    }
    await settle();
    // One read at release, one per follow-up; the cadence tick at 10 s is still on phase.
    expect(sources.recent.calls).toHaveLength(2 + RELEASE_FOLLOW_UP_MS.length);
    await clock.advance(10_000 - clock.now());
    expect(sources.recent.calls).toHaveLength(3 + RELEASE_FOLLOW_UP_MS.length);
  });

  it("skips release follow-ups when nobody is looking", async () => {
    const { clock, sources, reads: prompt, visibility } = reads();
    const stop = prompt.recent.subscribe(() => undefined);
    sources.recent.calls[0]!.resolve("before");
    await settle();
    void prompt.followRelease();
    sources.recent.calls[1]!.resolve("released");
    visibility.set(false);
    await clock.advance(RELEASE_FOLLOW_UP_MS.at(-1)!);
    expect(sources.recent.calls).toHaveLength(2);
    visibility.set(true);
    sources.recent.calls[2]!.resolve("visible again");
    await settle();
    stop();
    void prompt.followRelease();
    sources.recent.calls[3]!.resolve("closed");
    await clock.advance(RELEASE_FOLLOW_UP_MS.at(-1)!);
    expect(sources.recent.calls).toHaveLength(4);
    prompt.dispose();
    expect(clock.pending).toBe(0);
  });
});
