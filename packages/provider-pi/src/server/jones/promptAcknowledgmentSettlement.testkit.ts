import { assert, it } from "@effect/vitest";
import {
  MessageId,
  RunId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { PiPromptAcknowledgmentTestHarness } from "../adapter.test.ts";

type FakePi = Effect.Success<PiPromptAcknowledgmentTestHarness["makeFakePi"]>;
type TakeEvent = Effect.Success<
  ReturnType<PiPromptAcknowledgmentTestHarness["openRuntime"]>
>["takeEvent"];

const IDLE_STATE = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

export function testPiPromptAcknowledgmentSettlement({
  makeFakePi,
  openRuntime,
  startTurn,
  threadId,
  modelSelection,
  runtimePolicy,
  layerTest,
}: PiPromptAcknowledgmentTestHarness) {
  const openTurn = Effect.fnUntraced(function* (fake: FakePi, text?: string) {
    const opened = yield* openRuntime(fake);
    const providerThread = yield* opened.runtime.ensureThread({
      threadId,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(opened.runtime, providerThread, "default", [], text);
    const prompt = yield* fake.takeRequest("prompt");
    const running = yield* opened.takeEvent((event) => event.type === "provider_turn.updated");
    assert(running.type === "provider_turn.updated");
    return { ...opened, providerThread, prompt, providerTurnId: running.providerTurn.id };
  });

  // A tool item proves the pump handled agent_start before the test sends anything after it.
  const startNativeRun = Effect.fnUntraced(function* (fake: FakePi, takeEvent: TakeEvent) {
    yield* fake.emit({ type: "agent_start" });
    yield* fake.emit({ type: "tool_execution_start", toolCallId: "read-call", toolName: "read" });
    yield* takeEvent((event) => event.type === "turn_item.updated");
    yield* fake.emit({
      type: "tool_execution_end",
      toolCallId: "read-call",
      toolName: "read",
      result: { content: [] },
      isError: false,
    });
  });

  const steer = (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    providerThread: OrchestrationV2ProviderThread,
    providerTurnId: OrchestrationV2ProviderTurn["id"],
    steerOutcomes: Array<string>,
  ) =>
    runtime.steerTurn({
      providerThread,
      providerTurnId,
      threadId,
      runId: RunId.make("run:thread-pi-test:1"),
      message: {
        messageId: MessageId.make("message:missing-steer-ack"),
        text: "Continue the first turn",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      onNativeSteerOutcome: (outcome) => Effect.sync(() => void steerOutcomes.push(outcome)),
    });

  // Small steps let the pump schedule probe timers that a single large adjustment would skip.
  const advanceGradually = Effect.fnUntraced(function* (millis: number) {
    for (let elapsed = 0; elapsed < millis; elapsed += 100) yield* TestClock.adjust("100 millis");
  });

  // Steps virtual time until the next retry probe; its delay starts only after the pump runs.
  const advanceUntilStateProbe = Effect.fnUntraced(function* (fake: FakePi) {
    const probes = () => fake.allRequests().filter((request) => request["type"] === "get_state");
    const before = probes().length;
    for (let step = 0; step < 40 && probes().length === before; step++) {
      yield* TestClock.adjust("25 millis");
    }
    assert.isAbove(probes().length, before, "Pi should receive a retry probe");
  });

  it.effect.each([
    { source: "initial prompt", outcome: "completed" },
    { source: "read steer", outcome: "completed" },
    { source: "dialog", outcome: "completed" },
    { source: "busy reply", outcome: "completed" },
    { source: "unread steer", outcome: "failed" },
    { source: "idle probe", outcome: "failed" },
  ] as const)(
    "settles a live Pi turn with a missing ACK via $source as $outcome and reuses the session",
    ({ source, outcome }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const steersFirstTurn = source === "read steer" || source === "unread steer";
        if (!steersFirstTurn) fake.deferNextLifecycle("prompt");
        const { runtime, takeEvent, terminals, providerThread, prompt, providerTurnId } =
          yield* openTurn(fake);
        const steerOutcomes: Array<string> = [];
        let missingOffer = prompt;
        if (steersFirstTurn) {
          yield* startNativeRun(fake, takeEvent);
          fake.deferNextLifecycle("prompt");
          yield* steer(runtime, providerThread, providerTurnId, steerOutcomes);
          missingOffer = yield* fake.takeRequest("prompt");
          if (source === "read steer") {
            yield* fake.emit({
              type: "message_start",
              message: {
                role: "user",
                content: [{ type: "text", text: "Continue the first turn" }],
              },
            });
          }
          yield* fake.emit({ type: "agent_settled" });
        } else if (source === "idle probe") {
          yield* fake.emit({ type: "compaction_start" });
          yield* fake.emit({ type: "compaction_end", result: { summary: "Compacted" } });
        } else {
          if (source === "busy reply") fake.queueState({ isStreaming: true });
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "agent_settled" });
        }

        yield* fake.takeRequest("get_state");
        yield* TestClock.adjust("500 millis");
        assert.lengthOf(terminals, 0);
        if (source === "dialog") {
          yield* fake.emit({
            type: "extension_ui_request",
            id: "during-ack-grace",
            method: "confirm",
            title: "Continue?",
          });
          const dialog = yield* takeEvent(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          );
          assert(dialog.type === "runtime_request.updated");
          yield* TestClock.adjust("2 seconds");
          assert.lengthOf(terminals, 0);
          yield* runtime.respondToRuntimeRequest({
            requestId: dialog.runtimeRequest.id,
            decision: "accept",
          });
          yield* fake.takeRequest("extension_ui_response");
          yield* fake.takeRequest("get_state");
          yield* TestClock.adjust("500 millis");
        } else if (source === "busy reply") {
          // No lifecycle event follows the busy reply; reconciliation must recheck on its own.
          yield* TestClock.adjust("1 second");
          yield* fake.takeRequest("get_state");
          assert.lengthOf(terminals, 0);
          yield* TestClock.adjust("500 millis");
        }
        if (outcome === "completed") {
          const beforeConfirmation = fake.allRequests().length;
          yield* TestClock.adjust("1500 millis");
          assert.isTrue(
            fake
              .allRequests()
              .slice(beforeConfirmation)
              .some((request) => request["type"] === "get_state"),
            "Pi should receive a confirmation probe within the grace window",
          );
        } else {
          // Pi reports idle while input hooks run, so the old one-second grace is not evidence.
          yield* advanceGradually(1_500);
          assert.lengthOf(terminals, 0);
          yield* TestClock.adjust("27 seconds");
          assert.lengthOf(terminals, 0);
          yield* TestClock.adjust("3 seconds");
        }
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.deepEqual(
          terminals.map((terminal) => [terminal.providerTurnId, terminal.status]),
          [[providerTurnId, outcome]],
        );
        if (outcome === "failed") {
          assert.match(terminals[0]?.failure?.message ?? "", /did not acknowledge or start/);
        }
        // A failed turn marks the session as errored; the next turn below shows it is reusable.
        assert.equal(runtime.providerSession.status, outcome === "failed" ? "error" : "ready");
        const firstTurnOffers = steersFirstTurn ? 2 : 1;
        assert.lengthOf(
          fake.allRequests().filter((request) => request["type"] === "prompt"),
          firstTurnOffers,
        );

        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread, "default", [], "Next turn", undefined, 2);
        const nextPrompt = yield* fake.takeRequest("prompt");
        const nextRunning = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        assert(nextRunning.type === "provider_turn.updated");
        assert.notEqual(nextRunning.providerTurn.id, providerTurnId);
        for (const id of [missingOffer["id"], undefined]) {
          yield* fake.emit({
            type: "response",
            command: "prompt",
            ...(id === undefined ? {} : { id }),
            success: false,
            error: "Late rejection from the first turn",
          });
        }
        yield* fake.emit({
          type: "response",
          id: nextPrompt["id"],
          command: "prompt",
          success: true,
          data: { disposition: "handled" },
        });
        const nextTerminal = yield* takeEvent(
          (event) => event.type === "turn.terminal" && event.runOrdinal === 2,
        );
        assert(nextTerminal.type === "turn.terminal");
        assert.equal(nextTerminal.status, "completed");
        assert.equal(nextTerminal.providerTurnId, nextRunning.providerTurn.id);
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(terminals, 2);
        assert.deepEqual(steerOutcomes, []);
        assert.lengthOf(
          fake.allRequests().filter((request) => request["type"] === "prompt"),
          firstTurnOffers + 1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a steer in a slow input hook owned by its turn until its run settles", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent, terminals, providerThread, providerTurnId } =
        yield* openTurn(fake);
      yield* startNativeRun(fake, takeEvent);
      fake.deferNextLifecycle("prompt");
      const steerOutcomes: Array<string> = [];
      yield* steer(runtime, providerThread, providerTurnId, steerOutcomes);
      const steerOffer = yield* fake.takeRequest("prompt");

      // The preceding run settles while the steer is still inside Pi's async input hook.
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* advanceGradually(3_000);
      assert.lengthOf(terminals, 0);

      yield* fake.emit({
        type: "extension_ui_request",
        id: "input-hook-dialog",
        method: "confirm",
        title: "Rewrite the steer?",
      });
      const dialog = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      assert(dialog.type === "runtime_request.updated");
      assert.equal(dialog.runtimeRequest.providerTurnId, providerTurnId);
      // The open dialog holds settlement past the acknowledgment deadline.
      yield* TestClock.adjust("40 seconds");
      assert.lengthOf(terminals, 0);
      yield* runtime.respondToRuntimeRequest({
        requestId: dialog.runtimeRequest.id,
        decision: "accept",
      });
      yield* fake.takeRequest("extension_ui_response");
      yield* fake.takeRequest("get_state");
      yield* advanceGradually(5_000);
      assert.lengthOf(terminals, 0);

      // The input hook finishes and Pi starts the steer's own run.
      fake.setStreaming(true);
      yield* fake.emit({
        type: "response",
        id: steerOffer["id"],
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      yield* fake.takeRequest("get_state");
      yield* startNativeRun(fake, takeEvent);
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "completed");
      assert.equal(terminal.providerTurnId, providerTurnId);
      yield* TestClock.adjust("40 seconds");
      assert.lengthOf(terminals, 1);
      assert.deepEqual(steerOutcomes, ["accepted"]);
      assert.lengthOf(
        fake.allRequests().filter((request) => request["type"] === "prompt"),
        2,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("interrupts a handled command once while its idle probe is in flight", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.deferNextLifecycle("prompt");
      const { runtime, takeEvent, terminals, providerThread, prompt, providerTurnId } =
        yield* openTurn(fake, "/handled-command");
      const probing = yield* Deferred.make<void>();
      fake.deferNextState(probing);
      yield* fake.emit({
        type: "response",
        id: prompt["id"],
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      });
      yield* Deferred.await(probing);
      // Abort succeeds on idle Pi, which then emits no agent_settled.
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      yield* fake.resolveDeferredState(IDLE_STATE);
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "interrupted");
      assert.equal(terminal.providerTurnId, providerTurnId);
      yield* TestClock.adjust("5 seconds");
      assert.lengthOf(terminals, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails an unacknowledged turn once state probes are exhausted", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.deferNextLifecycle("prompt");
      const { runtime, takeEvent, terminals, providerThread, prompt, providerTurnId } =
        yield* openTurn(fake);
      fake.failNextState();
      yield* fake.emit({ type: "compaction_start" });
      yield* fake.emit({ type: "compaction_end", result: { summary: "Compacted" } });
      yield* fake.takeRequest("get_state");
      for (let attempt = 2; attempt <= 3; attempt++) {
        fake.failNextState();
        yield* advanceUntilStateProbe(fake);
      }
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.providerTurnId, providerTurnId);
      assert.match(terminal.failure?.message ?? "", /stopped answering state checks/);

      // The retired offer releases the start barrier; its late reply cannot settle the next turn.
      yield* startTurn(runtime, providerThread, "default", [], "Next turn", undefined, 2);
      const nextPrompt = yield* fake.takeRequest("prompt");
      assert.equal(nextPrompt["message"], "Next turn");
      yield* fake.emit({
        type: "response",
        id: prompt["id"],
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const nextTerminal = yield* takeEvent(
        (event) => event.type === "turn.terminal" && event.runOrdinal === 2,
      );
      assert(nextTerminal.type === "turn.terminal");
      assert.equal(nextTerminal.status, "completed");
      assert.lengthOf(terminals, 2);
      assert.lengthOf(
        fake.allRequests().filter((request) => request["type"] === "prompt"),
        2,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
}
