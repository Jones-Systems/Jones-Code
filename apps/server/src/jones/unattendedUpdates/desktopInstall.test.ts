import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fence from "../updates/UpdateAdmissionFence.ts";
import {
  createHandoffWatch,
  HANDOFF_TIMEOUT,
  makeDesktopUnattended,
  type UnattendedSkip,
} from "./desktopInstall.ts";

const handle = "a".repeat(64);
const requestId = "prepared-request";
const jones: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "staged",
  environmentId: EnvironmentId.make("fixture-laptop"),
  currentVersion: "1",
  stagedHandle: handle,
  capability: { check: true, download: true, install: true },
};
const input = {
  environmentId: jones.environmentId!,
  currentVersion: "1",
  stagedHandle: handle,
  continueRunningThreads: true,
};
const report = (
  phase: JonesUpdateState["phase"],
  extra: Partial<Omit<DesktopUpdateStatusReport, "state">> = {},
): DesktopUpdateStatusReport => ({
  version: 1,
  type: "desktopUpdateStatus",
  ...extra,
  state: {
    enabled: true,
    status: "downloaded",
    channel: "latest",
    currentVersion: "1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    jones: { ...jones, phase },
  },
});
const turnStart = [{ request: { type: "provider-turn.start" } }];
const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
  discard: true,
});

const fixture = (options: { readonly attach?: boolean; readonly commits?: boolean } = {}) =>
  Effect.gen(function* () {
    const fence = yield* Fence.make;
    if (options.attach !== false) yield* fence.attach;
    const reports = yield* PubSub.unbounded<DesktopUpdateStatusReport>();
    const asked: unknown[] = [];
    let answer: Partial<Omit<DesktopUpdateStatusReport, "state">> | undefined = {
      outcome: "ready-to-install",
    };
    const receiver: Parameters<typeof makeDesktopUnattended>[0]["receiver"] = {
      desktopUpdates: Effect.gen(function* () {
        const queue = yield* PubSub.subscribe(reports);
        return { latest: Option.none(), changes: Stream.fromSubscription(queue) };
      }),
      requestDesktopUpdate: (id, target) =>
        Effect.gen(function* () {
          asked.push(target);
          if (answer !== undefined)
            yield* PubSub.publish(reports, report("staged", { ...answer, requestId: id }));
        }),
    };
    const log: string[] = [];
    const ended: string[] = [];
    let attemptLeft = true;
    const desktop = makeDesktopUnattended({
      receiver,
      fence,
      install: (_input, beforeCommit) =>
        Effect.gen(function* () {
          const withdrawn = yield* beforeCommit(requestId);
          if (withdrawn !== undefined)
            return { ...jones, phase: "blocked" as const, message: withdrawn };
          log.push("commit");
          return options.commits === false
            ? { ...jones, phase: "blocked" as const, message: "The commit was not sent." }
            : { ...jones, phase: "installing" as const };
        }),
      reopened: Effect.sync(() => {
        log.push("reopened");
      }),
    });
    const install = (finalCheck: Effect.Effect<UnattendedSkip | undefined> = Effect.undefined) =>
      desktop.install(input, {
        finalCheck,
        beginAttempt: Effect.sync(() => {
          const begins = attemptLeft;
          attemptLeft = false;
          log.push(`attempt:${begins}`);
          return begins;
        }),
        onEnded: (reason) =>
          Effect.sync(() => {
            ended.push(reason);
          }),
      });
    return {
      fence,
      desktop,
      install,
      log,
      ended,
      asked,
      publish: (next: DesktopUpdateStatusReport) =>
        PubSub.publish(reports, next).pipe(Effect.andThen(settle)),
      setAnswer: (next: typeof answer) => {
        answer = next;
      },
      admits: Effect.isSuccess(fence.admit(turnStart)),
    };
  });

it.effect("holds new work back from the handoff until the desktop reports a failure", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    expect(yield* f.install()).toBeUndefined();
    expect(f.log).toEqual(["attempt:true", "commit"]);
    expect(yield* f.admits).toBe(false);
    yield* f.publish(report("installing"));
    expect(yield* f.admits).toBe(false);
    yield* f.publish(report("staged", { requestId, outcome: "failed", reason: "Rolled back." }));
    expect(f.ended).toEqual(["Rolled back."]);
    expect(yield* f.admits).toBe(true);
    // The turn refused during the handoff gets another chance to start.
    expect(f.log).toEqual(["attempt:true", "commit", "reopened"]);
  }).pipe(Effect.scoped),
);

it.effect("withdraws without spending the attempt when work arrives during the final check", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const arrives = f.admits.pipe(Effect.as(undefined));
    expect(yield* f.install(arrives)).toMatchObject({ code: "work-arrived" });
    expect(f.log).toEqual([]);
    expect(yield* f.fence.isOpen).toBe(true);
    // Nothing was spent, so the next pass can still install.
    expect(yield* f.install()).toBeUndefined();
    expect(f.log).toEqual(["attempt:true", "commit"]);
  }).pipe(Effect.scoped),
);

it.effect("withdraws with the rule that no longer holds", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const skip = { code: "recent-message", reason: "Someone sent a message." };
    expect(yield* f.install(Effect.succeed(skip))).toEqual(skip);
    expect(f.log).toEqual([]);
    expect(yield* f.admits).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("does not commit a build whose attempt is already spent", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.install();
    yield* f.publish(report("staged", { requestId, outcome: "failed" }));
    expect(yield* f.install()).toMatchObject({ code: "already-attempted" });
    expect(f.log.filter((entry) => entry === "commit")).toHaveLength(1);
    expect(yield* f.admits).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("does not install where new work cannot be held back", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ attach: false });
    expect(yield* f.install()).toMatchObject({ code: "admission-unavailable" });
    expect(f.log).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("does not install beside another handoff", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const other = yield* f.fence.raise("manual");
    expect(yield* f.install()).toMatchObject({ code: "update-in-progress" });
    yield* other.release;
    expect(f.log).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("reopens and records the failure when the commit is never sent", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ commits: false });
    expect(yield* f.install()).toBeUndefined();
    yield* settle;
    expect(f.ended).toEqual(["The commit was not sent."]);
    expect(yield* f.admits).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("stops holding work back when the desktop never answers", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.install();
    yield* settle;
    yield* TestClock.adjust(HANDOFF_TIMEOUT);
    yield* settle;
    expect(f.ended).toEqual(["The desktop app neither restarted nor reported an outcome."]);
    expect(yield* f.admits).toBe(true);
  }).pipe(Effect.scoped),
);

it("reads an install that stopped after it began, and ignores other requests", () => {
  const watch = createHandoffWatch(requestId);
  expect(watch(report("staged"))).toBeUndefined();
  expect(watch(report("staged", { requestId: "other", outcome: "failed" }))).toBeUndefined();
  expect(watch(report("preparing"))).toBeUndefined();
  expect(watch(report("blocked", { reason: "Recovery was refused." }))).toBe(
    "Recovery was refused.",
  );
});

it.effect("reports the laptop guard that refused, and one that never answered", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    expect(yield* f.desktop.readiness(handle)).toBeUndefined();
    expect(f.asked).toEqual([{ action: "unattended-readiness", stagedHandle: handle }]);
    f.setAnswer({ outcome: "failed", unattendedGuard: "on-battery", reason: "On battery." });
    expect(yield* f.desktop.readiness(handle)).toEqual({
      code: "on-battery",
      reason: "On battery.",
    });
    f.setAnswer(undefined);
    const pending = yield* f.desktop.readiness(handle).pipe(Effect.forkScoped);
    yield* settle;
    yield* TestClock.adjust("5 minutes");
    expect(yield* Fiber.join(pending)).toMatchObject({ code: "guards-unavailable" });
  }).pipe(Effect.scoped),
);
