import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Admission from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { makeFakePi, makeFakePiAdapter } from "../fakePi.testkit.ts";
import { PI_PROVIDER } from "../adapter.ts";

it.effect("honors Stop before spawning Pi", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakePi({ killExitsProcess: true });
    const adapter = yield* makeFakePiAdapter(fake);
    const abandoned: string[] = [];
    let stopped = false;
    const result = yield* AdapterHarness.open(
      {
        ...adapter,
        openSession: (input) =>
          adapter.openSession({
            ...input,
            runtimeLifecycle: {
              reserve: () => Effect.succeed("pi-generation"),
              admit: () =>
                Effect.sync(() => {
                  stopped = true;
                }),
              bind: ({ providerThread }) => Effect.succeed(providerThread),
              invalidate: () => Effect.void,
              abandon: (id) =>
                Effect.sync(() => {
                  abandoned.push(id);
                }),
            },
          }),
      },
      { model: "default" },
    ).pipe(
      Effect.provideService(
        Admission.CurrentRevalidation,
        Effect.suspend(() =>
          stopped
            ? Effect.fail(
                new ProviderAdapterProtocolError({ driver: PI_PROVIDER, detail: "Start stopped" }),
              )
            : Effect.void,
        ),
      ),
      Effect.result,
    );
    assert.isEmpty(fake.lastSpawn().args);
    assert.deepEqual(abandoned, ["pi-generation"]);
    assert.equal(result._tag, "Failure");
  }).pipe(Effect.provide(AdapterHarness.testLayer())),
);

it.effect("honors Stop before switching Pi to a new session", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakePi({
      killExitsProcess: true,
      autoCompletePrompt: true,
      initialSessionFile: "/fake/start.jsonl",
    });
    const harness = yield* AdapterHarness.open(yield* makeFakePiAdapter(fake), {
      model: "default",
    });
    const previous = yield* harness.ensureThread();
    const result = yield* harness
      .ensureThread({ forceNewNativeThread: true })
      .pipe(
        Effect.provideService(
          Admission.CurrentRevalidation,
          Effect.fail(
            new ProviderAdapterProtocolError({ driver: PI_PROVIDER, detail: "Start stopped" }),
          ),
        ),
        Effect.result,
      );
    assert.isEmpty(fake.requestsOf("new_session"));
    assert.equal(result._tag, "Failure");
    assert.equal((yield* previous.turn("next")).terminal.status, "completed");
  }).pipe(Effect.provide(AdapterHarness.testLayer())),
);

it.effect("Pi already rechecks admission after the offer and before the first prompt", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakePi({ killExitsProcess: true, autoCompletePrompt: true });
    const adapter = yield* makeFakePiAdapter(fake);
    let stopped = false;
    const harness = yield* AdapterHarness.open(
      {
        ...adapter,
        openSession: (input) =>
          adapter.openSession(input).pipe(
            Effect.map((runtime) => ({
              ...runtime,
              startTurn: (turn) =>
                runtime.startTurn({
                  ...turn,
                  revalidateStartAdmission: Effect.suspend(() =>
                    stopped
                      ? Effect.fail(
                          new ProviderAdapterProtocolError({
                            driver: PI_PROVIDER,
                            detail: "Start stopped",
                          }),
                        )
                      : Effect.void,
                  ),
                }),
            })),
          ),
      },
      { model: "default" },
    );
    const thread = yield* harness.ensureThread();
    const result = yield* thread
      .startTurn("stopped", {
        onPromptOffer: Effect.sync(() => {
          stopped = true;
        }),
      })
      .pipe(Effect.result);
    assert.isTrue(stopped);
    assert.equal(result._tag, "Failure");
    assert.isEmpty(fake.requestsOf("prompt"));
    stopped = false;
    assert.equal((yield* thread.turn("next")).terminal.status, "completed");
  }).pipe(Effect.provide(AdapterHarness.testLayer())),
);
