import { describe, expect, it } from "vite-plus/test";
import { MAX_READS_IN_FLIGHT, ReadLane, type ReadLaneOptions } from "./readLane.ts";
import { ManualClock, ManualVisibility, scriptedSource, settle } from "./testClock.ts";

const refused = { _tag: "VoiceReviewForbiddenError" };

function lane(overrides: Partial<ReadLaneOptions<string>> = {}) {
  const clock = new ManualClock();
  const visibility = new ManualVisibility();
  const source = scriptedSource<string>();
  const read = new ReadLane<string>({
    read: source.read,
    intervalMs: 10_000,
    classify: (error) => (error === refused ? "refused" : "transient"),
    clock,
    visibility,
    ...overrides,
  });
  return { clock, visibility, source, lane: read };
}

describe("ReadLane", () => {
  it("reconciles cached and outstanding reads without renewing the cache or affecting later reads", async () => {
    const { source, lane: read, clock } = lane();
    const initial = read.read();
    source.calls[0]!.resolve("old");
    await initial;
    await clock.advance(100);
    const pending = read.refresh();
    read.reconcile(() => "confirmed");
    expect(read.getSnapshot()).toMatchObject({
      observation: { value: "confirmed", receivedAt: 0 },
      settled: 1,
    });
    source.calls[1]!.resolve("old");
    expect((await pending).value).toBe("confirmed");
    expect(read.getSnapshot().observation?.value).toBe("confirmed");
    const later = read.refresh();
    source.calls[2]!.resolve("fresh");
    expect((await later).value).toBe("fresh");
  });

  it("joins a read in flight and reuses a value within the caller's age limit", async () => {
    const { source, lane: read, clock } = lane();
    const first = read.read();
    const second = read.read();
    expect(source.calls).toHaveLength(1);
    source.calls[0]!.resolve("a");
    expect((await first).value).toBe("a");
    expect((await second).value).toBe("a");
    await clock.advance(2_000);
    expect((await read.read({ maxAgeMs: 5_000 })).value).toBe("a");
    expect(source.calls).toHaveLength(1);
    // Too old for this caller: a new read.
    void read.read({ maxAgeMs: 1_000 });
    expect(source.calls).toHaveLength(2);
  });

  it("never lets a slower, older read replace a newer observation", async () => {
    const { source, lane: read, clock } = lane();
    const older = read.read();
    await clock.advance(1);
    const newer = read.refresh();
    expect(source.calls).toHaveLength(2);
    source.calls[1]!.resolve("new");
    await newer;
    source.calls[0]!.resolve("old");
    await older;
    expect(read.getSnapshot().observation?.value).toBe("new");
    // An older failure after a newer success is ignored too.
    await clock.advance(1);
    const late = read.read();
    await clock.advance(1);
    const latest = read.refresh();
    source.calls[3]!.resolve("latest");
    await latest;
    source.calls[2]!.reject(new Error("late"));
    await expect(late).rejects.toThrow("late");
    expect(read.getSnapshot()).toMatchObject({ observation: { value: "latest" }, failure: null });
  });

  it("refreshes past a hung read instead of waiting behind it", async () => {
    const { source, lane: read, clock } = lane();
    void read.read();
    await clock.advance(1);
    const refreshed = read.refresh();
    expect(source.calls).toHaveLength(2);
    source.calls[1]!.resolve("fresh");
    expect((await refreshed).value).toBe("fresh");
    expect(read.getSnapshot()).toMatchObject({ observation: { value: "fresh" }, reading: 1 });
  });

  it("orders a refresh after a read that started at the same instant", async () => {
    const { source, lane: read } = lane();
    // The clock does not move: a tie must not count the earlier read as started after the write.
    void read.read();
    const first = read.refresh();
    const joined = read.refresh();
    expect(source.calls).toHaveLength(2);
    expect(joined).toBe(first);
    source.calls[1]!.resolve("after");
    expect((await joined).value).toBe("after");
    // A later turn starts its own read.
    void read.refresh();
    expect(source.calls).toHaveLength(3);
  });

  it(`runs at most ${MAX_READS_IN_FLIGHT} reads and shares one trailing read`, async () => {
    const { source, lane: read, clock } = lane();
    void read.read();
    await clock.advance(1);
    void read.refresh();
    await clock.advance(1);
    const third = read.refresh();
    const fourth = read.refresh();
    expect(source.calls).toHaveLength(MAX_READS_IN_FLIGHT);
    source.calls[0]!.resolve("first");
    await settle();
    expect(source.calls).toHaveLength(3);
    source.calls[2]!.resolve("trailing");
    expect((await third).value).toBe("trailing");
    expect((await fourth).value).toBe("trailing");
  });

  it("keeps the read limit when another refresh races the queued refresh for a slot", async () => {
    const { source, lane: read } = lane();
    const first = read.read();
    void read.refresh();
    await settle();
    const queued = read.refresh();
    source.calls[0]!.resolve("first");
    await first;
    // Let the slot check run, then refresh before its separate promise callback could start.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    const competing = read.refresh();
    await settle();
    expect(read.getSnapshot().reading).toBe(MAX_READS_IN_FLIGHT);
    expect(source.calls).toHaveLength(3);
    source.calls[2]!.resolve("queued");
    expect((await queued).value).toBe("queued");
    await settle();
    source.calls[3]!.resolve("last");
    expect((await competing).value).toBe("last");
  });

  it.each(["dispose", "evict"])("drops a queued refresh on %s", async (action) => {
    const { source, lane: read, clock } = lane({ idleTtlMs: 100 });
    const stop = read.subscribe(() => undefined);
    void read.refresh();
    await settle();
    const queued = read.refresh();
    if (action === "dispose") read.dispose();
    else {
      stop();
      await clock.advance(100);
    }
    source.calls[0]!.resolve("late");
    await settle();
    expect(source.calls).toHaveLength(2);
    expect(read.getSnapshot()).toMatchObject({ observation: null, reading: 0 });
    await expect(queued).rejects.toThrow("cancelled");
  });

  it("reads on its cadence and never starts a second read from a tick", async () => {
    const { source, lane: read, clock } = lane();
    const stop = read.subscribe(() => undefined);
    expect(source.calls).toHaveLength(1);
    source.calls[0]!.resolve("a");
    await clock.advance(10_000);
    expect(source.calls).toHaveLength(2);
    // A read that takes 25 s spans two ticks without a second request.
    await clock.advance(25_000);
    expect(source.calls).toHaveLength(2);
    source.calls[1]!.resolve("b");
    await settle();
    expect(read.getSnapshot().observation?.value).toBe("b");
    // The next read stays on the original phase (t = 40 s).
    await clock.advance(4_999);
    expect(source.calls).toHaveLength(2);
    await clock.advance(1);
    expect(source.calls).toHaveLength(3);
    stop();
  });

  it("backs off repeated transient failures up to the cap", async () => {
    const { source, lane: read, clock } = lane({ maxBackoffMs: 40_000 });
    read.subscribe(() => undefined);
    const startTimes: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      startTimes.push(clock.now());
      const call = source.calls.at(-1)!;
      call.reject(new Error("timeout"));
      const before = source.calls.length;
      while (source.calls.length === before) await clock.advance(1_000);
    }
    const gaps = startTimes.slice(1).map((time, index) => time - startTimes[index]!);
    // The first failure keeps the cadence; later ones double up to the cap.
    expect(gaps).toEqual([10_000, 20_000, 40_000, 40_000, 40_000]);
    // A success restores the cadence.
    source.calls.at(-1)!.resolve("ok");
    const before = source.calls.length;
    await clock.advance(10_000);
    expect(source.calls).toHaveLength(before + 1);
  });

  it("holds a refused source for the long retry, even when the view returns", async () => {
    const { source, lane: read, clock, visibility } = lane({ refusedRetryMs: 300_000 });
    read.subscribe(() => undefined);
    source.calls[0]!.reject(refused);
    await settle();
    expect(read.getSnapshot().failure?.kind).toBe("refused");
    expect(read.holding).toBe(true);
    visibility.set(false);
    visibility.set(true);
    await clock.advance(299_000);
    expect(source.calls).toHaveLength(1);
    await clock.advance(1_000);
    expect(source.calls).toHaveLength(2);
    expect(read.holding).toBe(false);
  });

  it("skips ticks while hidden and reads as soon as the view returns", async () => {
    const { source, lane: read, clock, visibility } = lane();
    read.subscribe(() => undefined);
    source.calls[0]!.resolve("a");
    visibility.set(false);
    await clock.advance(60_000);
    expect(source.calls).toHaveLength(1);
    visibility.set(true);
    expect(source.calls).toHaveLength(2);
  });

  it("keeps the last value warm for a reopened view, then evicts it", async () => {
    const { source, lane: read, clock } = lane({ idleTtlMs: 60_000 });
    let stop = read.subscribe(() => undefined);
    source.calls[0]!.resolve("a");
    await settle();
    stop();
    expect(read.active).toBe(false);
    await clock.advance(5_000);
    // Reopened within one interval: the value shows at once and no read starts.
    stop = read.subscribe(() => undefined);
    expect(read.getSnapshot().observation?.value).toBe("a");
    expect(source.calls).toHaveLength(1);
    stop();
    // Reopened later: the value is still there while a new read starts at once.
    await clock.advance(30_000);
    stop = read.subscribe(() => undefined);
    expect(read.getSnapshot().observation?.value).toBe("a");
    expect(source.calls).toHaveLength(2);
    stop();
    // After the idle time the value is dropped and a late result has no effect.
    await clock.advance(60_000);
    expect(read.getSnapshot().observation).toBeNull();
    source.calls[1]!.resolve("late");
    await settle();
    expect(read.getSnapshot()).toMatchObject({ observation: null, reading: 0 });
    expect(clock.pending).toBe(0);
  });

  it("stops every timer on dispose", async () => {
    const { source, lane: read, clock } = lane();
    read.subscribe(() => undefined);
    source.calls[0]!.resolve("a");
    await settle();
    read.dispose();
    expect(clock.pending).toBe(0);
    await clock.advance(60_000);
    expect(source.calls).toHaveLength(1);
  });

  it("notifies subscribers of reads starting and settling", async () => {
    const { source, lane: read } = lane();
    const seen: number[] = [];
    read.subscribe(() => seen.push(read.getSnapshot().reading));
    source.calls[0]!.resolve("a");
    await settle();
    expect(seen.at(-1)).toBe(0);
    expect(read.getSnapshot().settled).toBe(1);
  });
});
