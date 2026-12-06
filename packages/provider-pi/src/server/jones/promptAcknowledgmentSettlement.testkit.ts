import { assert, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { PiPromptAcknowledgmentTestHarness } from "../adapter.test.ts";

export function testPiPromptAcknowledgmentSettlement({
  makeFakePi,
  openRuntime,
  startTurn,
  threadId,
  modelSelection,
  runtimePolicy,
  layerTest,
}: PiPromptAcknowledgmentTestHarness) {
  it.effect.each(["initial prompt", "steer", "idle probe", "dialog", "native activity"] as const)(
    "settles a live Pi turn with a missing ACK via %s and reuses the session",
    (source) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent, terminals } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        if (source !== "steer") fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        const firstPrompt = yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert(running.type === "provider_turn.updated");
        const providerTurnId = running.providerTurn.id;
        const steerOutcomes: Array<string> = [];
        let missingOffer = firstPrompt;
        if (source === "steer") {
          yield* fake.emit({ type: "agent_start" });
          fake.deferNextLifecycle("prompt");
          yield* runtime.steerTurn({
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
          missingOffer = yield* fake.takeRequest("prompt");
        }
        if (source === "idle probe") {
          yield* fake.emit({ type: "compaction_start" });
          yield* fake.emit({ type: "compaction_end", result: { summary: "Compacted" } });
        } else {
          if (source === "initial prompt") yield* fake.emit({ type: "agent_start" });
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
        } else if (source === "native activity") {
          fake.queueState({ isStreaming: true });
          yield* TestClock.adjust("1500 millis");
          yield* fake.takeRequest("get_state");
          assert.lengthOf(terminals, 0);
          yield* fake.emit({ type: "agent_settled" });
          yield* fake.takeRequest("get_state");
          yield* TestClock.adjust("500 millis");
        }
        const beforeConfirmation = fake.allRequests().length;
        yield* TestClock.adjust("1500 millis");
        assert.isTrue(
          fake
            .allRequests()
            .slice(beforeConfirmation)
            .some((request) => request["type"] === "get_state"),
          "Pi should receive a confirmation probe within the grace window",
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.deepEqual(
          terminals.map((terminal) => [terminal.providerTurnId, terminal.status]),
          [[providerTurnId, "completed"]],
        );
        assert.equal(runtime.providerSession.status, "ready");
        const firstTurnOffers = source === "steer" ? 2 : 1;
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
}
