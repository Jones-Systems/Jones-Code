import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import type { ProviderSwitchServiceV2Shape } from "../../orchestration-v2/ProviderSwitchService.ts";

import { WriterRetirementPendingError } from "./admissionWait.ts";

interface Input {
  readonly text: string;
  readonly identity: string;
  readonly driver: "claudeAgent";
  readonly nativeResume: "same" | "missing";
  readonly workspaceRoot: string;
  readonly worktreePath?: string;
  readonly switchPlan?: ProviderSwitchServiceV2Shape["plan"];
  readonly manager?: Partial<ProviderSessionManagerV2Shape>;
}
interface Harness<E> {
  readonly startWithRetry: Effect.Effect<void, E>;
  readonly projection: () => OrchestrationV2ThreadProjection;
  readonly setProjection: (projection: OrchestrationV2ThreadProjection) => void;
  readonly open: unknown;
  readonly startRootRun: unknown;
}

const sourceSessionId = ProviderSessionId.make("previous-account-session");
const sourceInstanceId = ProviderInstanceId.make("previous-account");
const sourceDriver = ProviderDriverKind.make("claudeAgent");
const sourceGeneration = "previous-account-generation";

/**
 * A thread moving to another account whose old writer's proof is still outstanding, and a second
 * thread that starts in the same folder. Only the provider session layer is faked: both starts
 * take the real workspace leases.
 */
export function registerRetirementLeaseTests<E extends Error>(
  makeHarness: (input: Input) => Harness<E>,
) {
  const makeThreads = Effect.fnUntraced(function* (
    ownWorktree: boolean,
    threadWait: Effect.Effect<void, WriterRetirementPendingError> = Effect.void,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "retirement-lease-" });
    const workspace = { workspaceRoot: folder, ...(ownWorktree ? { worktreePath: folder } : {}) };
    const proof = yield* Deferred.make<void>();
    const observed = vi.fn();
    const detach = vi.fn(() => Effect.void);
    const waiting = makeHarness({
      ...workspace,
      text: "Continue on the other account",
      identity: "waiting",
      driver: "claudeAgent",
      nativeResume: "missing",
      switchPlan: () =>
        Effect.succeed({
          instanceChanged: true,
          modelChanged: false,
          targetProviderThreadId: null,
          releaseProviderSessionIds: [sourceSessionId],
          transition: { type: "create_with_handoff" },
        }),
      manager: {
        detach,
        awaitThreadRetirement: () => threadWait,
        captureThreadRetirement: (binding) =>
          Effect.succeed({
            binding,
            awaitRetired: Effect.sync(observed).pipe(
              Effect.andThen(Deferred.await(proof)),
              Effect.as({ binding, evidence: "producer_exited" as const }),
            ),
          }),
      },
    });
    const projection = waiting.projection();
    waiting.setProjection({
      ...projection,
      providerThreads: [
        ...projection.providerThreads,
        {
          ...projection.providerThreads[0]!,
          id: ProviderThreadId.make("previous-account-writer"),
          driver: sourceDriver,
          providerInstanceId: sourceInstanceId,
          providerSessionId: sourceSessionId,
          nativeThreadRef: {
            driver: sourceDriver,
            nativeId: "previous-account-native",
            strength: "strong",
          },
          runtimeIdentity: {
            ...ProviderAdapter.identityForRequest(
              ProviderAdapter.requestedRuntimeIdentity(
                { instanceId: sourceInstanceId, model: "previous" },
                sourceDriver,
              ),
              undefined,
            ),
            runtimeGeneration: sourceGeneration,
          },
        },
      ],
      providerSessions: [
        {
          id: sourceSessionId,
          driver: sourceDriver,
          providerInstanceId: sourceInstanceId,
          status: "ready",
          cwd: folder,
          model: "previous",
          capabilities: ClaudeProviderCapabilities,
          createdAt: projection.updatedAt,
          updatedAt: projection.updatedAt,
          lastError: null,
        },
      ],
    });
    const other = makeHarness({
      ...workspace,
      text: "Start in the same folder",
      identity: "other",
      driver: "claudeAgent",
      nativeResume: "same",
    });
    return { waiting, other, proof, observed, detach };
  });
  // Starts read folders from disk, which the test clock does not wait for.
  const eventually = (assertion: () => void) =>
    Effect.promise(() => vi.waitFor(assertion, { timeout: 5_000 }));
  const latestRun = (harness: Harness<E>) => harness.projection().runs.at(-1);

  it.effect.each(["arrives", "never arrives"] as const)(
    "another thread in the project starts while this one waits for its old session: proof %s",
    (outcome) =>
      Effect.gen(function* () {
        const { waiting, other, proof, observed, detach } = yield* makeThreads(false);
        const first = yield* waiting.startWithRetry.pipe(Effect.forkChild);
        yield* eventually(() => expect(observed).toHaveBeenCalled());
        yield* TestClock.adjust("2 seconds");
        const second = yield* other.startWithRetry.pipe(Effect.forkChild);
        yield* eventually(() => expect(second.pollUnsafe()).toBeDefined());
        yield* Fiber.join(second);
        expect(latestRun(other)?.status).toBe("running");
        expect(first.pollUnsafe()).toBeUndefined();
        expect(latestRun(waiting)?.status).toBe("starting");
        expect(waiting.open).not.toHaveBeenCalled();

        if (outcome === "arrives") {
          yield* Deferred.succeed(proof, undefined);
          yield* Fiber.join(first);
          expect(latestRun(waiting)?.status).toBe("running");
          expect(waiting.open).toHaveBeenCalledTimes(1);
          expect(waiting.startRootRun).toHaveBeenCalledTimes(1);
        } else {
          yield* TestClock.adjust("107 seconds");
          expect(first.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          // Success, so the effect worker does not start the same wait again.
          yield* Fiber.join(first);
          expect(latestRun(waiting)?.status).toBe("failed");
          expect(waiting.projection().turnItems.at(-1)).toMatchObject({
            title: "Previous provider is still releasing this conversation",
            failure: { message: expect.stringContaining("Please retry") },
          });
          expect(waiting.open).not.toHaveBeenCalled();
        }
        // Leaving the lease never releases the old session a second time.
        expect(detach).toHaveBeenCalledTimes(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("each newly pending thread retirement releases the project lease again", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<void>();
      const second = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const enteredAgain = yield* Deferred.make<void>();
      let calls = 0;
      const barrier = Effect.gen(function* () {
        if (++calls > 2) return;
        const initial = calls === 1;
        yield* Deferred.succeed(initial ? entered : enteredAgain, undefined);
        return yield* new WriterRetirementPendingError({
          providerSessionId: ProviderSessionId.make(initial ? "first" : "second"),
          awaitCompletion: Deferred.await(initial ? first : second),
        });
      });
      const { waiting, other, proof, detach } = yield* makeThreads(false, barrier);
      yield* Deferred.succeed(proof, undefined);
      const start = yield* waiting.startWithRetry.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.succeed(first, undefined);
      yield* Deferred.await(enteredAgain);
      const sibling = yield* other.startWithRetry.pipe(Effect.forkChild);
      yield* TestClock.adjust("104 seconds");
      yield* eventually(() => expect(sibling.pollUnsafe()).toBeDefined());
      yield* Fiber.join(sibling);
      expect(latestRun(other)?.status).toBe("running");
      expect(start.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(start);
      expect(latestRun(waiting)?.status).toBe("failed");
      expect(waiting.open).not.toHaveBeenCalled();
      expect(detach).toHaveBeenCalledTimes(1);
      yield* Deferred.succeed(second, undefined);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a project sibling starts before the old writer's initial grace expires", () =>
    Effect.gen(function* () {
      const { waiting, other, proof, observed, detach } = yield* makeThreads(false);
      const start = yield* waiting.startWithRetry.pipe(Effect.forkChild);
      yield* eventually(() => expect(observed).toHaveBeenCalled());
      const sibling = yield* other.startWithRetry.pipe(Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      yield* eventually(() => expect(sibling.pollUnsafe()).toBeDefined());
      yield* Fiber.join(sibling);
      yield* Deferred.succeed(proof, undefined);
      yield* Fiber.join(start);
      expect(waiting.startRootRun).toHaveBeenCalledTimes(1);
      expect(detach).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a second initial wait after reacquiring the lease uses the original deadline", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const threadWait = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.sleep("2 seconds")),
      );
      const { waiting, observed, proof, detach } = yield* makeThreads(false, threadWait);
      const first = yield* waiting.startWithRetry.pipe(Effect.forkChild);
      yield* eventually(() => expect(observed).toHaveBeenCalled());
      yield* TestClock.adjust("109 seconds");
      yield* Deferred.succeed(proof, undefined);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(first);
      expect(latestRun(waiting)?.status).toBe("failed");
      expect(waiting.projection().turnItems.at(-1)?.title).toBe(
        "Previous provider is still releasing this conversation",
      );
      expect(waiting.open).not.toHaveBeenCalled();
      expect(detach).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a wait inside a shared worktree ends within the budget and frees the worktree", () =>
    Effect.gen(function* () {
      const { waiting, other, observed } = yield* makeThreads(true);
      const first = yield* waiting.startWithRetry.pipe(Effect.forkChild);
      yield* eventually(() => expect(observed).toHaveBeenCalled());
      const second = yield* other.startWithRetry.pipe(Effect.forkChild);
      yield* TestClock.adjust("110 seconds");
      yield* eventually(() => expect(second.pollUnsafe()).toBeDefined());
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(latestRun(waiting)?.status).toBe("failed");
      expect(waiting.open).not.toHaveBeenCalled();
      expect(latestRun(other)?.status).toBe("running");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}
