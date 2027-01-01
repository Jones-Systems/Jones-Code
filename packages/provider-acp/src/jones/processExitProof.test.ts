import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeProcessExitProof } from "./processExitProof.ts";

const ended = { processExitConfirmed: Effect.succeed(true) };

describe("process exit proof", () => {
  it.effect("holds once every process the session started has ended", () =>
    Effect.gen(function* () {
      const proof = makeProcessExitProof();
      assert.isTrue(yield* proof.allExited, "a session that started nothing");
      proof.track({ ...ended });
      proof.track({ ...ended });
      assert.isTrue(yield* proof.allExited);
    }),
  );

  it.effect.each([
    ["a lost exit status", { processExitConfirmed: Effect.succeed(false) }],
    ["a process that cannot be observed", {}],
  ] as const)("is refused at once for %s, even beside a running process", ([, unproved]) =>
    Effect.gen(function* () {
      const proof = makeProcessExitProof();
      proof.track({ processExitConfirmed: Effect.never });
      proof.track(unproved);
      proof.track({ ...ended });
      assert.isFalse(yield* proof.allExited);
    }),
  );

  it.effect.each([
    ["ended with no subagent at work", () => Effect.succeed(false), true],
    ["ended while a subagent may work", () => Effect.succeed(true), false],
    ["ended, but its subagents cannot be read", undefined, false],
  ] as const)("counts a shared process's sessions as %s", ([, mayOutliveClose, proven]) =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<boolean>();
      const closed = yield* Deferred.make<ReadonlyArray<string>>();
      const proof = makeProcessExitProof(mayOutliveClose);
      proof.track({
        processExitConfirmed: Deferred.await(exited),
        sessionsClosed: Deferred.await(closed),
      });
      const proved = yield* proof.allExited.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(proved.pollUnsafe(), "an open session is no proof");
      yield* Deferred.succeed(closed, ["session"]);
      yield* Effect.yieldNow;
      assert.equal(proved.pollUnsafe() !== undefined, proven);
      yield* Deferred.succeed(exited, true);
      assert.isTrue(yield* Fiber.join(proved), "the process exit always counts");
    }),
  );

  it.effect("waits for an earlier process that is still running", () =>
    Effect.gen(function* () {
      const proof = makeProcessExitProof();
      const exited = yield* Deferred.make<boolean>();
      proof.track({ processExitConfirmed: Deferred.await(exited) });
      proof.track({ ...ended });
      const proved = yield* proof.allExited.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(proved.pollUnsafe());
      yield* Deferred.succeed(exited, true);
      assert.isTrue(yield* Fiber.join(proved));
    }),
  );
});
