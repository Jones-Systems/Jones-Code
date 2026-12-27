import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Admission from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import { CURSOR_TEST_LAYER, openCursorHarness } from "../fakeCursorRunner.ts";
import { CURSOR_PROVIDER } from "../CursorAgentSdk.ts";

it.effect("honors Stop while Cursor awaits prompt confirmation", () =>
  Effect.gen(function* () {
    const { thread, harness } = yield* openCursorHarness();
    let stopped = false;
    const result = yield* thread
      .startTurn("stopped", {
        onPromptOffer: Effect.sync(() => {
          stopped = true;
        }),
      })
      .pipe(
        Effect.provideService(
          Admission.CurrentRevalidation,
          Effect.suspend(() =>
            stopped
              ? Effect.fail(
                  new ProviderAdapterProtocolError({
                    driver: CURSOR_PROVIDER,
                    detail: "Start stopped",
                  }),
                )
              : Effect.void,
          ),
        ),
        Effect.result,
      );
    assert.isTrue(stopped);
    assert.equal(result._tag, "Failure");
    assert.equal((yield* thread.turn("next")).terminal.status, "completed");
    assert.notInclude(harness.assistantText(), "stopped");
    assert.include(harness.assistantText(), "next");
  }).pipe(Effect.provide(CURSOR_TEST_LAYER)),
);
