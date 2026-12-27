import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Admission from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
} from "../fakeCopilotSdk.ts";
import { COPILOT_PROVIDER } from "../sdk.ts";

it.effect.each(["launch", "create", "prompt"] as const)("honors Stop before Copilot %s", (phase) =>
  Effect.gen(function* () {
    const fake = new FakeCopilotRuntime();
    const adapter = yield* makeFakeCopilotAdapter(fake);
    let stopped = phase === "launch";
    const admission = Effect.suspend(() =>
      stopped
        ? Effect.fail(
            new ProviderAdapterProtocolError({ driver: COPILOT_PROVIDER, detail: "Start stopped" }),
          )
        : Effect.void,
    );
    const opened = yield* AdapterHarness.open(adapter, {
      cwd: "/work/project",
      model: "auto",
    }).pipe(Effect.provideService(Admission.CurrentRevalidation, admission), Effect.result);
    if (phase === "launch") {
      assert.isUndefined(fake.environment.T3CODE_THREAD_ID);
      assert.equal(opened._tag, "Failure");
      return;
    }
    if (opened._tag === "Failure") return yield* opened.failure;
    const thread = yield* opened.success.ensureThread();
    const sent: string[] = [];
    const reply = fake.onSend;
    fake.onSend = (session, message) => {
      sent.push(message.prompt);
      reply(session, message);
    };
    stopped = phase === "create";
    const result = yield* thread
      .startTurn("stopped", {
        onPromptOffer: Effect.sync(() => {
          stopped = true;
        }),
      })
      .pipe(Effect.provideService(Admission.CurrentRevalidation, admission), Effect.result);
    if (phase === "create") assert.isEmpty(fake.sessions);
    assert.isEmpty(sent);
    assert.equal(result._tag, "Failure");
    assert.equal((yield* thread.turn("next")).terminal.status, "completed");
    assert.lengthOf(sent, 1);
    assert.include(sent[0]!, "next");
  }).pipe(Effect.provide(COPILOT_TEST_LAYER)),
);
