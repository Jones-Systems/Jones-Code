import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  JarvisDeliveryCodeSchema,
  JarvisStatusSnapshotSchema,
  resolveJarvisDispatcherStage,
  sameJarvisStatus,
  type JarvisDeliveryCode,
  type JarvisStatusSnapshot,
} from "./jarvisStatus.ts";

const decodeStatus = Schema.decodeUnknownSync(JarvisStatusSnapshotSchema);
const delivery = {
  captureId: "c78fef68-7ed0-43e1-95b5-0ef032f86146",
  code: "dispatch_outcome_unknown",
  retryAllowed: false,
} as const;
const target = { environmentId: "env-dispatcher-a", threadId: "thread-dispatcher-a" };

function status(lastDelivery: unknown) {
  return { availability: "connected", captureState: "ready", lastDelivery };
}

describe("Jarvis Dispatcher target", () => {
  it("keeps the delivery target optional and bounded", () => {
    expect(decodeStatus(status(delivery)).lastDelivery).toEqual(delivery);
    expect(decodeStatus(status({ ...delivery, dispatcherTarget: target })).lastDelivery).toEqual({
      ...delivery,
      dispatcherTarget: target,
    });
    for (const dispatcherTarget of [
      null,
      { environmentId: "env-dispatcher-a" },
      { ...target, threadId: "" },
      { ...target, environmentId: "   " },
      { ...target, threadId: "thread\u0007a" },
      { ...target, environmentId: "e".repeat(257) },
    ]) {
      expect(() => decodeStatus(status({ ...delivery, dispatcherTarget }))).toThrow();
    }
  });

  it("classifies every delivery code by its Dispatcher stage", () => {
    const stages = Object.fromEntries(
      JarvisDeliveryCodeSchema.literals.map((code: JarvisDeliveryCode) => [
        code,
        resolveJarvisDispatcherStage(code),
      ]),
    );
    expect(Object.entries(stages).filter(([, stage]) => stage === "dispatched")).toEqual([
      ["dispatcher_needs_setup", "dispatched"],
      ["dispatcher_needs_reset", "dispatched"],
      ["dispatcher_needs_checkout", "dispatched"],
      ["dispatch_rejected", "dispatched"],
      ["dispatch_outcome_unknown", "dispatched"],
    ]);
    expect(Object.entries(stages).filter(([, stage]) => stage === "routing")).toEqual([
      ["broker_failed", "routing"],
      ["broker_unknown", "routing"],
      ["no_dispatcher_reachable", "routing"],
      ["review_blocked", "routing"],
    ]);
    expect(stages.transcript_held).toBe("none");
    expect(stages.queue_full).toBe("none");
  });

  it("treats a target arriving or changing as a status change", () => {
    const base = status(delivery) as JarvisStatusSnapshot;
    const targeted = decodeStatus(status({ ...delivery, dispatcherTarget: target }));
    const sameTarget = decodeStatus(status({ ...delivery, dispatcherTarget: { ...target } }));
    expect(sameJarvisStatus(base, targeted)).toBe(false);
    expect(sameJarvisStatus(targeted, sameTarget)).toBe(true);
    for (const changed of [
      { ...target, threadId: "thread-dispatcher-b" },
      { ...target, environmentId: "env-dispatcher-b" },
    ]) {
      expect(
        sameJarvisStatus(
          targeted,
          decodeStatus(status({ ...delivery, dispatcherTarget: changed })),
        ),
      ).toBe(false);
    }
  });
});
