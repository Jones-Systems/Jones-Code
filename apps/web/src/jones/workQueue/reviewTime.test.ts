import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceReviewHoldSettings } from "@t3tools/contracts/voiceReview";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  clampReviewTime,
  formatCountdown,
  formatReviewTimeLong,
  formatReviewTimeShort,
  ReviewTimeStore,
  type ReviewTimeApi,
} from "./reviewTime";

const environmentId = EnvironmentId.make("env-review-time");
const view = (hold_seconds: number, revision: number): VoiceReviewHoldSettings => ({
  source_id: "fixture-voice",
  hold_seconds,
  revision,
});
const tagged = (_tag: string) => Object.assign(new Error(_tag), { _tag });
// Lets the store's awaited reads finish; no clock is involved.
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

describe("review time formatting", () => {
  it("formats short, long and countdown forms, including a source's older minutes", () => {
    expect([0, 1, 30, 180, 300].map(formatReviewTimeShort)).toEqual([
      "Off",
      "1s",
      "30s",
      "3 min",
      "5 min",
    ]);
    expect([1, 30, 180].map(formatReviewTimeLong)).toEqual(["1 second", "30 seconds", "3 minutes"]);
    expect([0, 9, 59, 60, 165].map(formatCountdown)).toEqual(["0s", "9s", "59s", "1:00", "2:45"]);
    expect([0, 0.4, 12.6, 31, 300, Number.NaN].map(clampReviewTime)).toEqual([
      1, 1, 13, 30, 30, 30,
    ]);
  });
});

describe("ReviewTimeStore", () => {
  it("discards a late save after Check again finds no settings route on the same attachment", async () => {
    const store = new ReviewTimeStore();
    const pending = Promise.withResolvers<VoiceReviewHoldSettings>();
    const read = vi
      .fn<ReviewTimeApi["read"]>()
      .mockResolvedValueOnce(view(30, 1))
      .mockResolvedValueOnce(null);
    store.attach(environmentId, { read, update: () => pending.promise });
    await settle();
    const saving = store.save(environmentId, 0, 1);
    await store.load(environmentId);
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
    const changed = vi.fn();
    store.subscribe(changed);
    pending.resolve(view(0, 2));
    expect(await saving).toEqual({ kind: "failed", settings: null });
    expect(changed).not.toHaveBeenCalled();
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
  });

  it.each(["save", "recovery"] as const)(
    "discards a late %s when an unsupported source replaces the attachment",
    async (phase) => {
      const store = new ReviewTimeStore();
      const pending = Promise.withResolvers<VoiceReviewHoldSettings>();
      const recovering = Promise.withResolvers<void>();
      const read = vi
        .fn<ReviewTimeApi["read"]>()
        .mockResolvedValueOnce(view(30, 1))
        .mockImplementationOnce(() => {
          recovering.resolve();
          return pending.promise;
        });
      const detach = store.attach(environmentId, {
        read,
        update: () => (phase === "save" ? pending.promise : Promise.reject(new Error("timeout"))),
      });
      await settle();
      const saving = store.save(environmentId, 0, 1);
      if (phase === "recovery") await recovering.promise;
      detach();
      store.attach(environmentId, null);
      pending.resolve(view(0, 2));
      expect(await saving).toEqual({ kind: "failed", settings: null });
      expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
    },
  );

  it("never asks an unsupported server and reports a source without the route as unsupported", async () => {
    const store = new ReviewTimeStore();
    store.attach(environmentId, null);
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
    const read = vi.fn<ReviewTimeApi["read"]>(async () => null);
    const detach = store.attach(environmentId, { read, update: vi.fn() });
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "loading" });
    await settle();
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
    detach();
    expect(store.getSnapshot().has(environmentId)).toBe(false);
  });

  it("saves against the revision shown and reports conflicts with the value now in effect", async () => {
    const store = new ReviewTimeStore();
    const read = vi.fn<ReviewTimeApi["read"]>(async () => view(30, 1));
    const update = vi.fn<ReviewTimeApi["update"]>(async (payload) =>
      view(payload.hold_seconds, payload.expected_revision + 1),
    );
    store.attach(environmentId, { read, update });
    await settle();
    expect(await store.save(environmentId, 0, 1)).toEqual({ kind: "saved", settings: view(0, 2) });
    expect(update).toHaveBeenCalledWith({ hold_seconds: 0, expected_revision: 1 });
    expect(store.getSnapshot().get(environmentId)).toEqual({
      status: "ready",
      settings: view(0, 2),
    });

    update.mockRejectedValueOnce(tagged("VoiceReviewConflictError"));
    read.mockResolvedValueOnce(view(10, 3));
    expect(await store.save(environmentId, 5, 2)).toEqual({
      kind: "conflict",
      settings: view(10, 3),
    });
    expect(store.getSnapshot().get(environmentId)).toEqual({
      status: "ready",
      settings: view(10, 3),
    });

    update.mockRejectedValueOnce(tagged("VoiceReviewForbiddenError"));
    expect(await store.save(environmentId, 5, 3)).toEqual({ kind: "forbidden" });
  });

  it("shows a lost response as saved only when a fresh read confirms it", async () => {
    const store = new ReviewTimeStore();
    const read = vi.fn<ReviewTimeApi["read"]>(async () => view(30, 1));
    const update = vi.fn<ReviewTimeApi["update"]>(async () => {
      throw tagged("VoiceReviewUnavailableError");
    });
    store.attach(environmentId, { read, update });
    await settle();
    // Not applied: the read still shows the old value.
    expect(await store.save(environmentId, 15, 1)).toEqual({
      kind: "failed",
      settings: view(30, 1),
    });
    // Applied before the response was lost: the read confirms it.
    read.mockResolvedValueOnce(view(15, 2));
    expect(await store.save(environmentId, 15, 1)).toEqual({
      kind: "saved",
      settings: view(15, 2),
    });
    // Neither saved nor readable: nothing is claimed, and the shown value stays.
    read.mockRejectedValueOnce(new Error("offline"));
    expect(await store.save(environmentId, 5, 2)).toEqual({ kind: "failed", settings: null });
    expect(store.getSnapshot().get(environmentId)).toEqual({
      status: "ready",
      settings: view(15, 2),
    });
  });

  it("marks a first read failure as failed and ignores a superseded read", async () => {
    const store = new ReviewTimeStore();
    let resolveFirst: (value: VoiceReviewHoldSettings) => void = () => undefined;
    const read = vi
      .fn<ReviewTimeApi["read"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce(view(5, 4));
    store.attach(environmentId, { read, update: vi.fn() });
    await settle();
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "failed" });
    const slow = store.load(environmentId);
    await store.load(environmentId);
    resolveFirst(view(30, 1));
    await slow;
    expect(store.getSnapshot().get(environmentId)).toEqual({
      status: "ready",
      settings: view(5, 4),
    });
  });
});
