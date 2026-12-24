import { assert, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { PiPromptAcknowledgmentTestHarness } from "./adapterSuite.test.ts";

type FakePi = Effect.Success<PiPromptAcknowledgmentTestHarness["makeFakePi"]>;
type OpenedRuntime = Effect.Success<ReturnType<PiPromptAcknowledgmentTestHarness["openRuntime"]>>;
type TakeEvent = OpenedRuntime["takeEvent"];

const IDLE_STATE = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

const userMessage = (text: unknown) => ({
  type: "message_start",
  message: { role: "user", content: [{ type: "text", text: String(text) }] },
});

const countRequests = (fake: FakePi, type: string) =>
  fake.allRequests().filter((request) => request["type"] === type).length;

export function testPiPromptAcknowledgmentSettlement({
  makeFakePi,
  openRuntime,
  startTurn,
  threadId,
  modelSelection,
  runtimePolicy,
  layerTest,
}: PiPromptAcknowledgmentTestHarness) {
  const openTurn = Effect.fnUntraced(function* (
    fake: FakePi,
    text?: string,
    persisted?: OrchestrationV2ProviderThread,
  ) {
    const opened = yield* openRuntime(
      fake,
      "default",
      threadId,
      undefined,
      undefined,
      undefined,
      persisted?.nativeThreadRef?.nativeId ?? undefined,
    );
    const providerThread = yield* opened.runtime.ensureThread({
      threadId,
      modelSelection: modelSelection("default"),
      runtimePolicy,
      ...(persisted === undefined ? {} : { existingProviderThread: persisted }),
    });
    yield* startTurn(
      opened.runtime,
      providerThread,
      "default",
      [],
      text,
      undefined,
      persisted ? 2 : 1,
    );
    const prompt = yield* fake.takeRequest("prompt");
    const running = yield* opened.takeEvent((event) => event.type === "provider_turn.updated");
    assert(running.type === "provider_turn.updated");
    return { ...opened, providerThread, prompt, providerTurnId: running.providerTurn.id };
  });
  type OpenedTurn = Effect.Success<ReturnType<typeof openTurn>>;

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
    runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
    providerThread: OrchestrationV2ProviderThread,
    providerTurnId: OrchestrationV2ProviderTurn["id"],
    steerOutcomes: Array<string>,
    text = "Continue the first turn",
  ) =>
    runtime.steerTurn({
      providerThread,
      providerTurnId,
      threadId,
      runId: RunId.make("run:thread-pi-test:1"),
      message: {
        messageId: MessageId.make(`message:steer:${text}`),
        text,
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
    const before = countRequests(fake, "get_state");
    for (let step = 0; step < 40 && countRequests(fake, "get_state") === before; step++) {
      yield* TestClock.adjust("25 millis");
    }
    assert.isAbove(countRequests(fake, "get_state"), before, "Pi should receive a retry probe");
  });

  // An offer Pi never read can start from its input hook later, so its process is retired.
  const assertPiRecycled = Effect.fnUntraced(function* (
    fake: FakePi,
    opened: OpenedTurn,
    retiredOffer: { readonly [key: string]: unknown },
  ) {
    yield* opened.takeEvent(
      (event) =>
        event.type === "provider_session.updated" && event.providerSession.status === "stopped",
    );
    // The next turn is refused at once rather than held behind the retired offer.
    const refused = yield* startTurn(
      opened.runtime,
      opened.providerThread,
      "default",
      [],
      "Next turn",
      undefined,
      2,
    ).pipe(Effect.result);
    assert.equal(refused._tag, "Failure");
    const terminalCount = opened.terminals.length;
    const promptCount = countRequests(fake, "prompt");
    // The retired offer's input hook finishes on the old process after its turn ended.
    yield* fake.emit({
      type: "response",
      id: retiredOffer["id"],
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    yield* fake.emit({ type: "agent_start" });
    yield* fake.emit(userMessage(retiredOffer["message"]));
    yield* fake.emit({ type: "agent_settled" });
    yield* advanceGradually(2_000);
    yield* TestClock.adjust("40 seconds");
    assert.lengthOf(opened.terminals, terminalCount);
    assert.equal(countRequests(fake, "prompt"), promptCount);
  });

  // The server reopens the thread on a fresh Pi process, whose turns settle normally.
  const completeTurnOnFreshPi = Effect.fnUntraced(function* (
    persisted?: OrchestrationV2ProviderThread,
  ) {
    const fresh = yield* makeFakePi;
    const { takeEvent, terminals, prompt, providerTurnId, providerThread } = yield* openTurn(
      fresh,
      "Next turn",
      persisted,
    );
    if (persisted !== undefined) {
      assert.equal(providerThread.id, persisted.id);
      assert.equal(providerThread.nativeThreadRef?.nativeId, persisted.nativeThreadRef?.nativeId);
      assert.include(fresh.lastSpawn().args, "--session");
    }
    yield* fresh.emit({ type: "agent_start" });
    yield* fresh.emit(userMessage(prompt["message"]));
    yield* fresh.emit({ type: "agent_settled" });
    const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
    assert(terminal.type === "turn.terminal");
    assert.equal(terminal.status, "completed");
    assert.equal(terminal.providerTurnId, providerTurnId);
    yield* TestClock.adjust("40 seconds");
    assert.lengthOf(terminals, 1);
  });

  it.effect.each([
    { source: "initial prompt", outcome: "completed" },
    { source: "read steer", outcome: "completed" },
    { source: "dialog", outcome: "completed" },
    { source: "busy reply", outcome: "completed" },
    { source: "unread steer", outcome: "failed" },
    { source: "idle probe", outcome: "failed" },
  ] as const)(
    "settles a live Pi turn with a missing ACK via $source as $outcome",
    ({ source, outcome }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const steersFirstTurn = source === "read steer" || source === "unread steer";
        if (!steersFirstTurn) fake.deferNextLifecycle("prompt");
        const opened = yield* openTurn(fake);
        const { runtime, takeEvent, terminals, providerThread, prompt, providerTurnId } = opened;
        const steerOutcomes: Array<string> = [];
        let missingOffer = prompt;
        if (steersFirstTurn) {
          yield* startNativeRun(fake, takeEvent);
          fake.deferNextLifecycle("prompt");
          yield* steer(runtime, providerThread, providerTurnId, steerOutcomes);
          missingOffer = yield* fake.takeRequest("prompt");
          if (source === "read steer") yield* fake.emit(userMessage(missingOffer["message"]));
          yield* fake.emit({ type: "agent_settled" });
        } else if (source === "idle probe") {
          yield* fake.emit({ type: "compaction_start" });
          yield* fake.emit({ type: "compaction_end", result: { summary: "Compacted" } });
        } else {
          if (source === "busy reply") fake.queueState({ isStreaming: true });
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit(userMessage(prompt["message"]));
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
          const beforeConfirmation = countRequests(fake, "get_state");
          yield* TestClock.adjust("1500 millis");
          assert.isAbove(
            countRequests(fake, "get_state"),
            beforeConfirmation,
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
        const firstTurnOffers = steersFirstTurn ? 2 : 1;
        assert.equal(countRequests(fake, "prompt"), firstTurnOffers);
        if (outcome === "failed") {
          assert.match(terminals[0]?.failure?.message ?? "", /did not acknowledge or start/);
          assert.equal(terminals[0]?.evidenceKind, "local_failure");
          yield* assertPiRecycled(fake, opened, missingOffer);
          yield* completeTurnOnFreshPi();
          assert.deepEqual(steerOutcomes, []);
          return;
        }
        assert.equal(runtime.providerSession.status, "ready");

        // Pi read every retired offer, so the same process takes the next turn.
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
        assert.equal(countRequests(fake, "prompt"), firstTurnOffers + 1);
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
      assert.equal(countRequests(fake, "prompt"), 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not credit an unacknowledged steer with an earlier steer's read", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent, terminals, providerThread, prompt, providerTurnId } =
        yield* openTurn(fake);
      yield* startNativeRun(fake, takeEvent);
      yield* fake.emit(userMessage(prompt["message"]));
      const steerOutcomes: Array<string> = [];
      // Pi queues and acknowledges the first steer while its run continues.
      fake.setStreaming(true);
      yield* steer(runtime, providerThread, providerTurnId, steerOutcomes, "First steer");
      yield* fake.takeRequest("prompt");
      // The second steer is still inside Pi's async input hook, so it has no ACK yet.
      fake.deferNextLifecycle("prompt");
      yield* steer(runtime, providerThread, providerTurnId, steerOutcomes, "Second steer");
      const secondSteer = yield* fake.takeRequest("prompt");

      // Pi reads only the first steer, starts another step, and settles.
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit(userMessage("First steer"));
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      // A settled run with every offer read completes after a one-second confirmation.
      yield* advanceGradually(5_000);
      assert.lengthOf(terminals, 0);

      // The input hook finishes and Pi starts the second steer's own run.
      fake.setStreaming(true);
      yield* fake.emit({
        type: "response",
        id: secondSteer["id"],
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit(userMessage("Second steer"));
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "completed");
      assert.equal(terminal.providerTurnId, providerTurnId);
      yield* TestClock.adjust("40 seconds");
      assert.lengthOf(terminals, 1);
      assert.deepEqual(steerOutcomes, ["accepted", "accepted"]);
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

  it.effect("settles a stopped command only after its abort reaches Pi", () =>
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
      // Stop's queue clear is still unanswered when the idle probe returns.
      fake.deferNextLifecycle("clear_queue");
      const stopping = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      const clearQueue = yield* fake.takeRequest("clear_queue");
      yield* fake.resolveDeferredState(IDLE_STATE);
      yield* advanceGradually(1_000);
      assert.lengthOf(terminals, 0);
      assert.equal(countRequests(fake, "abort"), 0);

      yield* fake.emit({
        type: "response",
        id: clearQueue["id"],
        command: "clear_queue",
        success: true,
        data: { steering: [], followUp: [] },
      });
      yield* Fiber.join(stopping);
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "interrupted");
      assert.equal(terminal.providerTurnId, providerTurnId);

      // The old abort reached Pi before the next prompt, so it cannot interrupt that turn.
      yield* startTurn(runtime, providerThread, "default", [], "Next turn", undefined, 2);
      const nextPrompt = yield* fake.takeRequest("prompt");
      const requests = fake.allRequests();
      assert.isBelow(
        requests.findIndex((request) => request["type"] === "abort"),
        requests.indexOf(nextPrompt),
      );
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit(userMessage(nextPrompt["message"]));
      yield* fake.emit({ type: "agent_settled" });
      const nextTerminal = yield* takeEvent(
        (event) => event.type === "turn.terminal" && event.runOrdinal === 2,
      );
      assert(nextTerminal.type === "turn.terminal");
      assert.equal(nextTerminal.status, "completed");
      assert.equal(countRequests(fake, "abort"), 1);
      assert.lengthOf(terminals, 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails and recycles a command whose ACK and native events never arrive", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.deferNextLifecycle("prompt");
      const opened = yield* openTurn(fake, "/handled-command");
      const { takeEvent, terminals, prompt, providerTurnId } = opened;
      const probes = countRequests(fake, "get_state");
      yield* TestClock.adjust("29900 millis");
      assert.lengthOf(terminals, 0);
      assert.equal(countRequests(fake, "get_state"), probes);
      yield* TestClock.adjust("100 millis");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.providerTurnId, providerTurnId);
      assert.match(terminal.failure?.message ?? "", /did not acknowledge or start/);
      assert.isAbove(countRequests(fake, "get_state"), probes);
      yield* assertPiRecycled(fake, opened, prompt);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["late ACK", "missing ACK", "missing ACK after a dialog"] as const)(
    "reconciles a plainly stopped turn's steer with %s",
    (outcome) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const opened = yield* openTurn(fake);
        const { runtime, takeEvent, terminals, providerThread, providerTurnId } = opened;
        yield* startNativeRun(fake, takeEvent);
        fake.deferNextLifecycle("prompt");
        yield* steer(runtime, providerThread, providerTurnId, []);
        const steerOffer = yield* fake.takeRequest("prompt");
        // Plain Stop aborts the active run.
        yield* runtime.interruptTurn({ providerThread, providerTurnId });
        yield* fake.emit({ type: "agent_settled", aborted: true });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert(terminal.type === "turn.terminal");
        assert.equal(terminal.status, "interrupted");
        assert.equal(terminal.providerTurnId, providerTurnId);
        const next = yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Next turn",
          undefined,
          2,
        ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));

        if (outcome === "missing ACK after a dialog") {
          yield* fake.emit({
            type: "extension_ui_request",
            id: "interrupted-input",
            method: "confirm",
            title: "Old input",
          });
          const dialog = yield* takeEvent(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          );
          assert(dialog.type === "runtime_request.updated");
          yield* TestClock.adjust("31 seconds");
          assert.isUndefined(next.pollUnsafe());
          yield* runtime.respondToRuntimeRequest({
            requestId: dialog.runtimeRequest.id,
            decision: "decline",
          });
        }

        yield* TestClock.adjust("29900 millis");
        assert.isUndefined(next.pollUnsafe());
        assert.equal(countRequests(fake, "prompt"), 2);
        if (outcome !== "late ACK") {
          yield* TestClock.adjust("100 millis");
          assert.equal((yield* Fiber.join(next))._tag, "Failure");
          yield* assertPiRecycled(fake, opened, steerOffer);
          yield* completeTurnOnFreshPi(providerThread);
          return;
        }

        yield* fake.emit({
          type: "response",
          id: steerOffer["id"],
          command: "prompt",
          success: true,
          data: { disposition: "queued" },
        });
        assert.equal((yield* Fiber.join(next))._tag, "Success");
        const nextPrompt = yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit(userMessage(nextPrompt["message"]));
        yield* fake.emit({ type: "agent_settled" });
        const nextTerminal = yield* takeEvent(
          (event) => event.type === "turn.terminal" && event.runOrdinal === 2,
        );
        assert(nextTerminal.type === "turn.terminal");
        assert.equal(nextTerminal.status, "completed");
        yield* TestClock.adjust("40 seconds");
        assert.lengthOf(terminals, 2);
        assert.equal(
          (yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Still warm",
            undefined,
            3,
          ).pipe(Effect.result))._tag,
          "Success",
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["outer", "install"] as const)(
    "releases a start at %s admission when an aborted prompt ACK expires",
    (boundary) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent, terminals } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        // This start passes outer admission first, then waits on its model change.
        if (boundary === "install") fake.deferNextModelSelection();
        const suspended =
          boundary === "install"
            ? yield* startTurn(
                runtime,
                providerThread,
                "default",
                [],
                "Second turn",
                modelSelection("xai/grok-4.6"),
                2,
              ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
            : null;
        const modelRequest = suspended === null ? null : yield* fake.takeRequest("set_model");
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert(running.type === "provider_turn.updated");
        yield* runtime.interruptTurn({ providerThread, providerTurnId: running.providerTurn.id });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert(terminal.type === "turn.terminal");
        assert.equal(terminal.status, "interrupted");
        const next =
          suspended === null
            ? yield* startTurn(
                runtime,
                providerThread,
                "default",
                [],
                "Second turn",
                undefined,
                2,
              ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
            : suspended;
        if (modelRequest !== null) {
          yield* fake.emit({
            type: "response",
            id: modelRequest["id"],
            command: "set_model",
            success: true,
            data: { provider: "xai", id: "grok-4.6" },
          });
        }
        yield* TestClock.adjust("29900 millis");
        assert.isUndefined(next.pollUnsafe());
        assert.equal(countRequests(fake, "prompt"), 1);
        yield* TestClock.adjust("100 millis");
        assert.equal((yield* Fiber.join(next))._tag, "Failure");
        yield* takeEvent(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "stopped",
        );
        assert.equal(countRequests(fake, "prompt"), 1);
        assert.lengthOf(terminals, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails and recycles an unacknowledged turn once state probes are exhausted", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.deferNextLifecycle("prompt");
      const opened = yield* openTurn(fake);
      const { takeEvent, prompt, providerTurnId } = opened;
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
      yield* assertPiRecycled(fake, opened, prompt);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
}
