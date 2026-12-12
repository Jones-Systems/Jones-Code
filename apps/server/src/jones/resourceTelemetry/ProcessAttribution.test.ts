import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import * as ProcessAttribution from "./ProcessAttribution.ts";

const makeScope = Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));

describe("ProcessAttribution", () => {
  it.effect("keeps the newest scoped owner when an older registration closes", () =>
    Effect.gen(function* () {
      const attribution = yield* ProcessAttribution.make();
      const firstScope = yield* makeScope;
      const secondScope = yield* makeScope;

      yield* attribution
        .registerProviderRoot({ pid: 42, threadId: "thread-1", provider: "codex" })
        .pipe(Effect.provideService(Scope.Scope, firstScope));
      const beforeReplacement = yield* attribution.snapshot;
      yield* attribution
        .registerProviderRoot({ pid: 42, threadId: "thread-2", provider: "codex" })
        .pipe(Effect.provideService(Scope.Scope, secondScope));

      yield* Scope.close(firstScope, Exit.void);
      expect((yield* attribution.snapshot).get(42)?.owner.threadId).toBe("thread-2");

      yield* Scope.close(secondScope, Exit.void);
      expect((yield* attribution.snapshot).has(42)).toBe(false);
      expect(beforeReplacement.get(42)).toEqual({
        pid: 42,
        category: "provider-root",
        owner: { kind: "provider", threadId: "thread-1", provider: "codex" },
        registeredAtMs: expect.any(Number),
      });
    }),
  );

  it.effect("releases the registered PID even when the caller reuses the input", () =>
    Effect.gen(function* () {
      const attribution = yield* ProcessAttribution.make();
      const input = { pid: 42, threadId: "thread-1", provider: "codex" };
      const first = yield* makeScope;
      yield* attribution
        .registerProviderRoot(input)
        .pipe(Effect.provideService(Scope.Scope, first));
      input.pid = 43;
      yield* attribution.registerProviderRoot(input);
      yield* Scope.close(first, Exit.void);
      expect([...(yield* attribution.snapshot).keys()]).toEqual([43]);
    }),
  );

  it.effect("keeps exact-client launcher evidence distinct and fences delayed finalizers", () =>
    Effect.gen(function* () {
      const owner = yield* ProcessAttribution.make();
      const client = {};
      const first = yield* makeScope;
      const second = yield* makeScope;
      const identity = {
        platform: "linux" as const,
        bootId: "boot",
        pidNamespace: "pid:[1]",
        pid: 42,
        startTime: "1",
        startTimeUnit: "linux-clock-ticks-since-boot" as const,
        executableIdentity: "1:2:3:4",
        build: "unknown" as const,
      };
      const bind = owner.bindLauncher(client, identity);
      yield* bind.pipe(Effect.provideService(Scope.Scope, first));
      yield* owner.bindLauncher(client, null).pipe(Effect.provideService(Scope.Scope, first));
      expect(yield* owner.launcherFor(client)).toBeNull();
      yield* bind.pipe(Effect.provideService(Scope.Scope, second));
      yield* Scope.close(first, Exit.void);
      expect(yield* owner.launcherFor(client)).toEqual(identity);
      expect(yield* owner.launcherFor({})).toBeNull();
      yield* Scope.close(second, Exit.void);
      expect(yield* owner.launcherFor(client)).toBeNull();
    }),
  );
});
