import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Admission from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MUSE_DRIVER, MUSE_TEST_LAYER, makeFakeMuse, openMuseHarness } from "../fakeMuseHost.ts";
const modelSelection = {
  instanceId: ProviderInstanceId.make("muse-test"),
  model: "muse-spark-1.3-contributor",
};
it.effect("honors Stop before starting the Muse host", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeMuse();
    let opened = false;
    const result = yield* openMuseHarness(fake, {
      modelSelection,
      adapterOverrides: {
        createHost: async () => {
          opened = true;
          return fake.host;
        },
      },
    }).pipe(
      Effect.provideService(
        Admission.CurrentRevalidation,
        Effect.fail(
          new ProviderAdapterProtocolError({ driver: MUSE_DRIVER, detail: "Start stopped" }),
        ),
      ),
      Effect.result,
    );
    assert.isFalse(opened);
    assert.equal(result._tag, "Failure");
  }).pipe(Effect.provide(MUSE_TEST_LAYER)),
);
it.effect("honors Stop after Muse publishes the turn", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeMuse({ autoReply: true });
    const { thread, harness } = yield* openMuseHarness(fake, { modelSelection });
    let stopped = false;
    const result = yield* thread
      .startTurn("stopped", {
        onPromptOffer: Effect.sync(() => {
          stopped = true;
        }),
      })
      .pipe(
        Effect.provideService(Admission.CurrentPromptStop, () => Effect.sync(() => stopped)),
        Effect.result,
      );
    assert.isTrue(stopped);
    assert.isEmpty(fake.calls.filter((c) => c.method === "turn/start"));
    assert.equal(result._tag, "Failure");
    assert.equal((yield* thread.turn("next")).terminal.status, "completed");
    assert.equal(harness.terminals()[0]?.evidenceKind, "local_failure");
    assert.lengthOf(
      fake.calls.filter((c) => c.method === "turn/start"),
      1,
    );
  }).pipe(Effect.provide(MUSE_TEST_LAYER)),
);
it.effect("honors Stop during Muse initialization before session creation", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeMuse();
    let stopped = false;
    const result = yield* openMuseHarness(fake, {
      modelSelection,
      adapterOverrides: {
        createHost: async () => {
          stopped = true;
          return fake.host;
        },
      },
    }).pipe(
      Effect.provideService(
        Admission.CurrentRevalidation,
        Effect.suspend(() =>
          stopped
            ? Effect.fail(
                new ProviderAdapterProtocolError({ driver: MUSE_DRIVER, detail: "Start stopped" }),
              )
            : Effect.void,
        ),
      ),
      Effect.result,
    );
    assert.isTrue(stopped);
    assert.isEmpty(fake.calls.filter((c) => c.method === "session/start"));
    assert.equal(result._tag, "Failure");
  }).pipe(Effect.provide(MUSE_TEST_LAYER)),
);
