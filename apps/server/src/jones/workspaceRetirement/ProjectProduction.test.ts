import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";
import * as CompletionObservation from "./CompletionObservation.ts";
import { ownedFixture } from "./Conformance.testkit.ts";
import * as ProjectProduction from "./ProjectProduction.ts";
import { outputObligations } from "./ProducerFinalizer.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect.each(["succeeded", "failed", "cancelled"] as const)(
  "generic project script requests a %s record once even when capture is unavailable",
  (status) =>
    Effect.gen(function* () {
      // CompletionObservation.test.ts exercises publication and reaping with a real worker.
      const capture = vi.spyOn(CompletionObservation, "recordCompletion").mockReturnValue({
        status: "unavailable",
        reason: "metadata_deadline",
      });
      yield* Effect.acquireUseRelease(
        Effect.promise(ownedFixture),
        ({ worktree }) =>
          Effect.gen(function* () {
            const finish = yield* ProjectProduction.begin({
              threadId: "fixture",
              worktreePath: worktree,
              trigger: "setup",
            });
            yield* finish(status);
            yield* finish("cancelled");
            expect(capture).toHaveBeenCalledExactlyOnceWith({
              schema: "workspace-output-observation/v1",
              producer: "jones-project-setup",
              owner: "fixture",
              worktree,
              status,
              proofStatus: "deferred",
              roots: [],
              lineage: { threadId: "fixture" },
              omittedEnrichment: ["output_roots_not_declared"],
            });
            const obligations = yield* Effect.promise(() => outputObligations(worktree));
            expect(obligations).toHaveLength(0);
          }),
        ({ release }) => Effect.promise(release),
      );
    }),
);
it.effect("optional production recording never prevents a project script from running", () =>
  Effect.gen(function* () {
    const finish = yield* ProjectProduction.begin({
      threadId: "fixture",
      worktreePath: "/does-not-exist/jones-synthetic",
      trigger: "setup",
    });
    yield* finish("succeeded");
  }),
);
