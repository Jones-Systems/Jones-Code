import { makeCursorAdapter } from "./adapter.ts";
import { CURSOR_TEST_LAYER } from "./fakeCursorRunner.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { CurrentRevalidation } from "@t3tools/provider-core/server/jones/StartAdmission";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { CursorWorkerTimeout } from "../jones/cursorWorkerDeadlines.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorAgentSdkProcessRunner from "./CursorAgentSdkProcessRunner.ts";
import {
  deserializeRunResult,
  deserializeWorkerError,
  serializeRunResult,
  serializeWorkerError,
} from "./CursorAgentSdkWorkerProtocol.ts";
import { isCursorSdkError, tagCursorSdkError } from "./sdk.ts";

// Minimal fake worker script implementing the NDJSON worker protocol in a real child Node process.
const FAKE_WORKER_SCRIPT = `
const readline = require("node:readline");
const rawWrite = process.stdout.write.bind(process.stdout);
const send = (msg) => rawWrite(JSON.stringify(msg) + "\\n");
let heldSend;
let heldCloseId;
let didHoldClose = false;
const mode = process.env.FAKE_WORKER_MODE || "ok";
const quietTool = { callId: "quiet-shell", modelCallId: "model-1", toolCall: { type: "shell", args: { command: "quiet command" } } };
const sendRunCompletion = (sendId, result) => {
  if (mode !== "missing-native-result") {
    const nativeResult = mode === "different-native-run" ? { ...result, id: "another-run" } : result;
    send({ type: "runNativeDone", sendId, ok: true, result: nativeResult });
  }
  send({ type: "runDone", sendId, ok: true, result, ...(mode === "background-roster-barrier" ? { backgroundShellRosterClosed: true } : {}) });
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let oldShellSendId;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "open") {
    if (mode === "config-error") {
      send({
        type: "response",
        id: req.id,
        ok: false,
        error: {
          method: "agent.create",
          cause: {
            name: "ConfigurationError",
            message: "Cannot use this model: bad-model",
            sdkErrorKind: "ConfigurationError",
          },
        },
      });
      return;
    }
    rawWrite("non-json noise that must be ignored\\n");
    send({ type: "response", id: req.id, ok: true, result: { agentId: "agent-worker-1" } });
    return;
  }
  if (req.type === "send") {
    if (mode === "hang-send" || (mode === "peer-timeout" && req.message === "stall")) {
      send({ type: "protocolLog", providerSessionId: "provider-session-worker-test", event: { direction: "incoming", stage: "decoded", payload: { type: "run.started", runId: "pending", agentId: "agent-worker-1" } } });
      return;
    }
    if (mode === "quiet-tool") {
      send({ type: "delta", sendId: req.id, update: { type: "tool-call-started", ...quietTool } });
      send({ type: "response", id: req.id, ok: true, result: { runId: "run-worker-1", agentId: "agent-worker-1" } });
      return;
    }
    if (mode.startsWith("silent-run")) {
      send({ type: "response", id: req.id, ok: true, result: { runId: "run-worker-1", agentId: "agent-worker-1" } });
      return;
    }
    if (mode === "crash-mid-run") {
      send({ type: "response", id: req.id, ok: true, result: { runId: "run-crash", agentId: "agent-worker-1" } });
      process.stderr.write("fatal worker boom\\n");
      process.exit(17);
      return;
    }
    if (req.confirmPrompt) {
      heldSend = { ...req, confirmPrompt: false };
      send({ type: "promptReady", sendId: req.id });
      return;
    }
    // Emit an early delta before the send response to verify parent buffering/ordering.
    send({ type: "startupPhase", sendId: req.id, phase: "plugins" });
    send({ type: "delta", sendId: req.id, update: { type: "text-delta", text: "early-" } });
    send({ type: "response", id: req.id, ok: true, result: { runId: "run-worker-1", agentId: "agent-worker-1" } });
    if (mode === "cancel") {
      return;
    }
    send({ type: "delta", sendId: req.id, update: { type: "text-delta", text: "late" } });
    if (mode === "background-roster-barrier" && req.listenBackgroundShells) {
      send({ type: "backgroundShell", sessionId: req.sessionId, sendId: req.id, event: { type: "started", id: "sh-before-close", command: "sleep 60" } });
    }
    sendRunCompletion(req.id, {
      id: "run-worker-1",
      requestId: "req-1",
      status: "finished",
      result: "early-late",
      model: { id: "default" },
      durationMs: 5,
    });
    if (mode === "exit-after-done") {
      rawWrite("", () => process.exit(0));
    }
    if (mode === "background-shell" && req.listenBackgroundShells) {
      if (req.message === "watch it") {
        oldShellSendId = req.id;
        send({ type: "backgroundShell", sessionId: req.sessionId, sendId: req.id, event: { type: "started", id: "sh-1", pid: 4101, command: "sleep 60" } });
      } else {
        send({ type: "backgroundShell", sessionId: req.sessionId, sendId: oldShellSendId, event: { type: "started", id: "sh-2", pid: 4102, command: "tail -f" } });
      }
    }
    return;
  }
  if (req.type === "confirmPrompt") {
    send({ type: "response", id: req.id, ok: true, result: null });
    rl.emit("line", JSON.stringify(heldSend));
    return;
  }
  if (req.type === "stopBackgroundShell") {
    send({ type: "backgroundShell", sessionId: req.sessionId, sendId: oldShellSendId, event: { type: "ended", id: req.shellId, pid: 4101, command: "sleep 60", completionUnconfirmed: true, stopped: true, exitCode: undefined, outputPath: undefined } });
    send({ type: "response", id: req.id, ok: true, result: null });
    if (mode === "background-shell") {
      rawWrite("", () => process.exit(19));
    }
    return;
  }
  if (req.type === "steer") {
    if (mode.startsWith("silent-run")) {
      send({ type: "delta", sendId: req.sendId, update: { type: "text-delta", text: "progress" } });
    }
    if (req.text === "acknowledge close" && heldCloseId !== undefined) {
      send({ type: "response", id: heldCloseId, ok: true, result: null });
      heldCloseId = undefined;
    }
    if (mode === "quiet-tool" && req.text === "finish tool") {
      send({ type: "delta", sendId: req.sendId, update: { type: "tool-call-completed", ...quietTool } });
    }
    send({ type: "response", id: req.id, ok: true, result: "complete_delivered" });
    return;
  }
  if (req.type === "cancel") {
    send({ type: "protocolLog", providerSessionId: "provider-session-worker-test", event: { direction: "incoming", stage: "decoded", payload: { type: "run.cancel", runId: "run-worker-1" } } });
    send({ type: "response", id: req.id, ok: true, result: null });
    sendRunCompletion(req.sendId, {
      id: "run-worker-1",
      requestId: "req-1",
      status: "cancelled",
      model: { id: "default" },
      durationMs: 2,
    });
    return;
  }
  if (req.type === "listMessages") {
    send({ type: "response", id: req.id, ok: true, result: [{ id: "m1", role: "assistant", text: "early-late" }] });
    return;
  }
  if (req.type === "readContextUsage") {
    send({ type: "response", id: req.id, ok: true, result: { usedTokens: 120, maxTokens: 1000 } });
    return;
  }
  if (req.type === "runCheckpointed") {
    const result = req.runId === "invalid-checkpoint-reply" ? null : req.runId === "run-worker-1";
    send({ type: "response", id: req.id, ok: true, result });
    return;
  }
  if (req.type === "rewindAfterRun") {
    send({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "textGenerate" && mode === "hang-text") {
    send({ type: "protocolLog", providerSessionId: "provider-session-worker-test", event: { direction: "incoming", stage: "decoded", payload: { type: "run.started", runId: "text", agentId: "text" } } });
    return;
  }
  if (req.type === "cancelTextGenerate") {
    send({ type: "protocolLog", providerSessionId: "provider-session-worker-test", event: { direction: "incoming", stage: "decoded", payload: { type: "run.cancel", runId: "text" } } });
    send({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "textGenerate") {
    if (mode === "rate-limit-text") {
      send({
        type: "response",
        id: req.id,
        ok: true,
        result: {
          id: "run-tg-1",
          requestId: "req-tg-1",
          status: "error",
          model: { id: "default" },
          durationMs: 3,
          error: {
            name: "RateLimitError",
            message: "Too many requests",
            code: "PRO_USER_USAGE_LIMIT",
            status: 429,
            sdkErrorKind: "CursorSdkError",
          },
        },
      });
      return;
    }
    send({
      type: "response",
      id: req.id,
      ok: true,
      result: {
        id: "run-tg-1",
        requestId: "req-tg-1",
        status: "finished",
        result: JSON.stringify({ title: "Out of process" }),
        model: { id: "default" },
        durationMs: 3,
      },
    });
    return;
  }
  if (req.type === "closeSession") {
    if (mode === "silent-run-close-delayed" && !didHoldClose) {
      didHoldClose = true;
      heldCloseId = req.id;
      send({ type: "protocolLog", providerSessionId: "provider-session-worker-test", event: { direction: "outgoing", stage: "decoded", payload: { type: "agent.close", agentId: "fixture-close-received" } } });
      return;
    }
    if (mode === "silent-run-close-refused") {
      send({ type: "response", id: req.id, ok: false, error: { method: "agent.close", cause: { name: "Error", message: "Session did not drain" } } });
      return;
    }
    send({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "close") {
    send({ type: "response", id: req.id, ok: true, result: null });
    rawWrite("", () => process.exit(0));
  }
});
rl.on("close", () => process.exit(0));
`;

const openInput = {
  operation: "create" as const,
  options: { model: { id: "default" } },
  threadId: ThreadId.make("thread-worker-test"),
  providerSessionId: ProviderSessionId.make("provider-session-worker-test"),
};

describe("CursorAgentSdkWorkerProtocol", () => {
  it("preserves SDK error classification, rate limits, and abort causes without loading @cursor/sdk", () => {
    const configErr = tagCursorSdkError(
      new Error("Cannot use this model: mystery"),
      "ConfigurationError",
    );
    const restoredConfig = deserializeWorkerError(serializeWorkerError(configErr));
    assert.isTrue(isCursorSdkError(restoredConfig, "ConfigurationError"));
    assert.isTrue(isCursorSdkError(restoredConfig, "CursorSdkError"));
    assert.isFalse(isCursorSdkError(restoredConfig, "AuthenticationError"));

    const rateErr = Object.assign(new Error("Quota exceeded"), {
      name: "RateLimitError",
      code: "PRO_USER_USAGE_LIMIT",
      status: 429,
    });
    const restoredResult = deserializeRunResult(
      serializeRunResult({
        id: "r1",
        requestId: "req1",
        status: "error",
        model: { id: "default" },
        durationMs: 1,
        error: rateErr,
      } as never),
    );
    assert.isTrue(CursorAgentSdk.isCursorUsageLimitError(restoredResult.error));
    assert.equal(restoredResult.error?.message, "Quota exceeded");

    const abortInner = Object.assign(new Error("aborted"), { name: "AbortError" });
    const wrappedAbort = new Error("outer", { cause: abortInner });
    const restoredAbort = deserializeWorkerError(serializeWorkerError(wrappedAbort));
    assert.isTrue(CursorAgentSdk.isCursorCancellationError(restoredAbort));

    const nullProto = Object.create(null) as Record<string, unknown>;
    const restoredNullProto = deserializeWorkerError(serializeWorkerError(nullProto));
    assert.equal(restoredNullProto.message, "[Unserializable error]");
  });
});

describe("CursorAgentSdkProcessRunner", () => {
  const writeFakeWorker = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-worker-test-" });
    const scriptPath = path.join(dir, "fake-worker.cjs");
    yield* fs.writeFileString(scriptPath, FAKE_WORKER_SCRIPT);
    return scriptPath;
  });

  it.effect.each(["spawn", "open"] as const)("honors Stop before Cursor worker %s", (phase) =>
    Effect.gen(function* () {
      const scriptPath = yield* writeFakeWorker;
      const executable = yield* HostProcess.ExecutablePath;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let spawned = false;
      let stopped = false;
      const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
        resolveLaunch: Effect.sync(() => {
          stopped = phase === "spawn";
          return { command: executable, args: [scriptPath] };
        }),
        protocolLoggerFor: () => undefined,
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner.spawn(command).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  spawned = true;
                  stopped = true;
                }),
              ),
            ),
          ),
        ),
      );
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const adapter = yield* makeCursorAdapter({
        instanceId: ProviderInstanceId.make("cursor"),
        environment: { HOME: cwd },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, runner),
        Effect.provide(TestProviderHost.layer({ cwd })),
      );
      const abandoned: string[] = [];
      const harness = yield* AdapterHarness.open(
        {
          ...adapter,
          openSession: (input) =>
            adapter.openSession({
              ...input,
              runtimeLifecycle: {
                reserve: () => Effect.succeed("cursor-generation"),
                admit: () => Effect.void,
                bind: ({ providerThread, runtimeGeneration, requested, observed }) =>
                  Effect.succeed({
                    ...providerThread,
                    runtimeIdentity: { runtimeGeneration, requested, observed },
                  }),
                invalidate: () => Effect.void,
                abandon: (generation) =>
                  Effect.sync(() => {
                    abandoned.push(generation);
                  }),
              },
            }),
        },
        { cwd, model: "composer-2.5" },
      );
      const result = yield* harness.ensureThread().pipe(
        Effect.provideService(
          CurrentRevalidation,
          Effect.suspend(() =>
            stopped
              ? Effect.fail(
                  new ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: "Start stopped",
                  }),
                )
              : Effect.void,
          ),
        ),
        Effect.result,
      );
      assert.equal(spawned, phase === "open");
      assert.equal(result._tag, "Failure");
      assert.deepEqual(abandoned, ["cursor-generation"]);
      yield* harness.ensureThread();
    }).pipe(Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("bounds a live worker's missing send reply and starts a replacement worker", () =>
    Effect.gen(function* () {
      const scriptPath = yield* writeFakeWorker;
      const executable = yield* HostProcess.ExecutablePath;
      const received = yield* Deferred.make<void>();
      let launches = 0;
      const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
        resolveLaunch: Effect.sync(() => ({
          command: executable,
          args: [scriptPath],
          env: { FAKE_WORKER_MODE: ++launches === 1 ? "hang-send" : "ok" },
        })),
        protocolLoggerFor: () => (event) =>
          event.payload.type === "run.started"
            ? Deferred.succeed(received, undefined).pipe(Effect.asVoid)
            : Effect.void,
      });
      const session = yield* runner.open(openInput);
      const sending = yield* Effect.forkChild(session.send({ message: "hello" }));
      yield* Deferred.await(received);
      yield* TestClock.adjust("59 seconds");
      assert.isUndefined(sending.pollUnsafe());
      assert.isTrue(session.isAlive?.());
      yield* TestClock.adjust("1 second");

      const error = yield* Fiber.join(sending).pipe(Effect.flip);
      assert.equal(error.method, "run.start");
      assert.instanceOf(error.cause, CursorWorkerTimeout);
      assert.match(CursorAgentSdk.cursorSdkFailureMessage(error), /did not acknowledge/);
      assert.isFalse(session.isAlive?.());
      yield* session.close;

      const replacement = yield* runner.open(openInput);
      const run = yield* replacement.send({ message: "new request" });
      assert.equal((yield* run.wait).status, "finished");
      assert.equal(launches, 2);
      yield* replacement.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([false, true])(
    "bounds a silent acknowledged send with run progress %s",
    (withProgress) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const progress = yield* Deferred.make<void>();
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "silent-run" },
          }),
          protocolLoggerFor: () => undefined,
        });
        const session = yield* runner.open(openInput);
        const run = yield* session.send({
          message: "hello",
          onDelta: () => Deferred.succeed(progress, undefined).pipe(Effect.asVoid),
        });
        const waiting = yield* Effect.forkChild(run.wait);
        yield* TestClock.adjust("9 minutes");
        assert.isUndefined(waiting.pollUnsafe());
        if (withProgress) {
          yield* run.steer!("keep going");
          yield* Deferred.await(progress);
        }
        yield* TestClock.adjust("1 minute");
        if (withProgress) {
          assert.isUndefined(waiting.pollUnsafe());
          assert.isTrue(session.isAlive?.());
          yield* TestClock.adjust("9 minutes");
        }

        const error = yield* Fiber.join(waiting).pipe(Effect.flip);
        assert.equal(error.method, "run.wait");
        assert.instanceOf(error.cause, CursorWorkerTimeout);
        assert.match(
          CursorAgentSdk.cursorSdkFailureMessage(error),
          /stopped reporting run progress/,
        );
        assert.isFalse(session.isAlive?.());
        assert.isTrue(Exit.isFailure(yield* Effect.exit(run.nativeWait)));
        yield* session.close;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["acknowledged", "delayed", "refused"] as const)(
    "preserves a progressing peer only if the silent session closes (%s)",
    (closeResult) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const closeReceived = yield* Deferred.make<void>();
        const closeAcknowledged = closeResult !== "refused";
        let launches = 0;
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.sync(() => {
            launches += 1;
            return {
              command: executable,
              args: [scriptPath],
              env: {
                FAKE_WORKER_MODE:
                  closeResult === "acknowledged" ? "silent-run" : `silent-run-close-${closeResult}`,
              },
            };
          }),
          protocolLoggerFor: () => (event) =>
            event.payload.type === "agent.close" &&
            event.payload.agentId === "fixture-close-received"
              ? Deferred.succeed(closeReceived, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        const silentSession = yield* runner.open(openInput);
        const peerSession = yield* runner.open({
          ...openInput,
          threadId: ThreadId.make("peer"),
          providerSessionId: ProviderSessionId.make("peer-session"),
        });
        const silent = yield* silentSession.send({ message: "silent" });
        const peer = yield* peerSession.send({ message: "busy" });
        const silentWait = yield* Effect.forkChild(silent.wait);
        const peerWait = yield* Effect.forkChild(peer.wait);
        yield* TestClock.adjust("9 minutes");
        // The peer reports progress right before the silent run's deadline.
        assert.equal(yield* peer.steer!("keep going"), "complete_delivered");
        yield* TestClock.adjust("1 minute");
        if (closeResult === "delayed") {
          yield* Deferred.await(closeReceived);
          yield* TestClock.adjust("3 seconds");
          assert.isUndefined(silentWait.pollUnsafe());
          assert.isTrue(peerSession.isAlive?.());
          yield* TestClock.adjust("1 second");
          yield* peer.steer!("acknowledge close");
        }
        assert.instanceOf(
          (yield* Fiber.join(silentWait).pipe(Effect.flip)).cause,
          CursorWorkerTimeout,
        );
        assert.equal(launches, 1);
        assert.isFalse(silentSession.isAlive?.());
        assert.strictEqual(peerSession.isAlive?.(), closeAcknowledged);
        if (closeAcknowledged) {
          assert.isUndefined(peerWait.pollUnsafe());
          yield* peer.cancel;
          assert.strictEqual((yield* Fiber.join(peerWait)).status, "cancelled");
        } else {
          assert.match(
            String((yield* Fiber.join(peerWait).pipe(Effect.flip)).cause),
            /worker exited/,
          );
        }
        yield* silentSession.close;
        yield* peerSession.close;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["refused", "delayed"] as const)(
    "leaves a peer running when an ordinary close is %s",
    (closeResult) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const closeReceived = yield* Deferred.make<void>();
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: `silent-run-close-${closeResult}` },
          }),
          protocolLoggerFor: () => (event) =>
            event.payload.type === "agent.close" &&
            event.payload.agentId === "fixture-close-received"
              ? Deferred.succeed(closeReceived, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        const session = yield* runner.open(openInput);
        const peerSession = yield* runner.open({
          ...openInput,
          threadId: ThreadId.make("peer"),
          providerSessionId: ProviderSessionId.make("peer-session"),
        });
        const peer = yield* peerSession.send({ message: "busy" });
        const peerWait = yield* Effect.forkChild(peer.wait);
        const closing = yield* Effect.forkChild(session.close);
        if (closeResult === "delayed") {
          yield* Deferred.await(closeReceived);
          yield* TestClock.adjust("3 seconds");
        }
        yield* Fiber.join(closing);
        assert.isTrue(peerSession.isAlive?.());
        assert.isUndefined(peerWait.pollUnsafe());
        yield* peer.cancel;
        assert.strictEqual((yield* Fiber.join(peerWait)).status, "cancelled");
        yield* peerSession.close;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drains a peer's received terminal frames after a stalled send kills the worker", () =>
    Effect.gen(function* () {
      const scriptPath = yield* writeFakeWorker;
      const executable = yield* HostProcess.ExecutablePath;
      const sendStalled = yield* Deferred.make<void>();
      const deltaStarted = yield* Deferred.make<void>();
      const releaseDelta = yield* Deferred.make<void>();
      const delivered: string[] = [];
      const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
        resolveLaunch: Effect.succeed({
          command: executable,
          args: [scriptPath],
          env: { FAKE_WORKER_MODE: "peer-timeout" },
        }),
        protocolLoggerFor: () => (event) =>
          event.payload.type === "run.started" && event.payload.runId === "pending"
            ? Deferred.succeed(sendStalled, undefined).pipe(Effect.asVoid)
            : Effect.void,
      });
      const peer = yield* runner.open(openInput);
      const stalled = yield* runner.open(openInput);
      const run = yield* peer.send({
        message: "finish",
        onDelta: (update) =>
          Effect.gen(function* () {
            if (update.type !== "text-delta") return;
            if (update.text === "early-") {
              yield* Deferred.succeed(deltaStarted, undefined);
              yield* Deferred.await(releaseDelta);
            }
            delivered.push(update.text);
          }),
      });
      yield* Deferred.await(deltaStarted);
      const nativeResult = yield* run.nativeWait;
      assert.equal(nativeResult.status, "finished");
      const waiting = yield* Effect.forkChild(run.wait);
      const sending = yield* Effect.forkChild(stalled.send({ message: "stall" }));
      // Its worker frame follows both of the peer's terminal frames on stdout.
      yield* Deferred.await(sendStalled);
      yield* TestClock.adjust("60 seconds");
      assert.instanceOf((yield* Fiber.join(sending).pipe(Effect.flip)).cause, CursorWorkerTimeout);
      assert.isFalse(peer.isAlive?.());
      assert.isUndefined(waiting.pollUnsafe());

      yield* Deferred.succeed(releaseDelta, undefined);
      assert.deepEqual(yield* Fiber.join(waiting), nativeResult);
      assert.deepEqual(delivered, ["early-", "late"]);
      yield* peer.close;
      yield* stalled.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["session", "runner"] as const)(
    "settles a received terminal run with a blocked delta when the %s closes",
    (closeTarget) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const scope = yield* Scope.Scope;
        const runnerScope = yield* Scope.fork(scope);
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({ command: executable, args: [scriptPath] }),
          protocolLoggerFor: () => undefined,
        }).pipe(Effect.provideService(Scope.Scope, runnerScope));
        const session = yield* runner.open(openInput);
        const peer = closeTarget === "session" ? yield* runner.open(openInput) : undefined;
        const deltaStarted = yield* Deferred.make<void>();
        const releaseDelta = yield* Deferred.make<void>();
        const deltaInterrupted = yield* Deferred.make<void>();
        const delivered: string[] = [];
        const run = yield* session.send({
          message: "finish",
          onDelta: (update) =>
            Effect.gen(function* () {
              if (update.type !== "text-delta") return;
              if (update.text === "early-") {
                yield* Deferred.succeed(deltaStarted, undefined);
                yield* Deferred.await(releaseDelta).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(deltaInterrupted, undefined)),
                );
              }
              delivered.push(update.text);
            }),
        });
        yield* Deferred.await(deltaStarted);
        // The message reply follows both terminal frames on stdout.
        yield* session.listMessages;
        const nativeResult = yield* run.nativeWait;
        const waiting = yield* Effect.forkChild(run.wait);
        const closing = yield* Effect.forkChild(
          closeTarget === "session" ? session.close : Scope.close(runnerScope, Exit.void),
          { startImmediately: true },
        );
        if (peer === undefined) {
          yield* session.ended!;
        } else {
          // The peer's reply follows the worker's close-session acknowledgement.
          yield* peer.listMessages;
        }
        yield* TestClock.adjust("1 second");
        assert.isDefined(waiting.pollUnsafe());
        const error = yield* Fiber.join(waiting).pipe(Effect.flip);
        assert.match(CursorAgentSdk.cursorSdkFailureMessage(error), /callbacks did not finish/);
        yield* Fiber.join(closing);
        assert.isFalse(session.isAlive?.());
        assert.deepEqual(yield* run.nativeWait, nativeResult);

        yield* Deferred.await(deltaInterrupted);
        yield* Deferred.succeed(releaseDelta, undefined);
        assert.deepEqual(delivered, []);
        assert.equal(yield* Effect.flip(run.wait), error);
        if (peer !== undefined) {
          assert.isTrue(peer.isAlive?.());
          yield* peer.close;
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["delta callback", "protocol log"] as const)(
    "delivers nothing after session.close returns while a %s stays blocked uninterruptibly",
    (blockedIn) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const blocked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const resumed = yield* Deferred.make<void>();
        let sessionClosed = false;
        const afterClose: string[] = [];
        const block = Deferred.succeed(blocked, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Deferred.succeed(resumed, undefined)),
          Effect.uninterruptible,
        );
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({ command: executable, args: [scriptPath] }),
          protocolLoggerFor: () => (event) =>
            Effect.gen(function* () {
              const { payload } = event;
              if (payload.type !== "interaction.update" && payload.type !== "run.completed") return;
              if (sessionClosed) afterClose.push(`log:${payload.type}`);
              if (
                blockedIn === "protocol log" &&
                payload.type === "interaction.update" &&
                payload.update.type === "text-delta" &&
                payload.update.text === "late"
              ) {
                yield* block;
              }
            }),
        });
        const session = yield* runner.open(openInput);
        const peer = yield* runner.open(openInput);
        const run = yield* session.send({
          message: "finish",
          onDelta: (update) =>
            Effect.gen(function* () {
              if (update.type !== "text-delta") return;
              if (sessionClosed) afterClose.push(`delta:${update.text}`);
              if (blockedIn === "delta callback" && update.text === "early-") yield* block;
            }),
        });
        yield* Deferred.await(blocked);
        // The message reply follows both terminal frames on stdout.
        yield* session.listMessages;
        const waiting = yield* Effect.forkChild(run.wait);
        const closing = yield* Effect.forkChild(session.close, { startImmediately: true });
        // The peer's reply follows the worker's close-session acknowledgement.
        yield* peer.listMessages;
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(closing);
        sessionClosed = true;

        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(resumed);
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        assert.deepEqual(afterClose, []);
        assert.match(
          CursorAgentSdk.cursorSdkFailureMessage(yield* Fiber.join(waiting).pipe(Effect.flip)),
          /callbacks did not finish/,
        );
        assert.isTrue(peer.isAlive?.());
        yield* peer.close;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([true, false])(
    "honors the quiet tool allowance when the tool returns: %s",
    (toolReturns) =>
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "quiet-tool" },
          }),
          protocolLoggerFor: () => undefined,
        });
        const toolCompleted = yield* Deferred.make<void>();
        const session = yield* runner.open(openInput);
        const run = yield* session.send({
          message: "run quiet tool",
          onDelta: (update) =>
            update.type === "tool-call-completed"
              ? Deferred.succeed(toolCompleted, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        const waiting = yield* Effect.forkChild(run.wait);
        yield* TestClock.adjust("9 minutes");
        assert.equal(yield* run.steer!("keep going"), "complete_delivered");
        yield* TestClock.adjust("3 minutes");
        assert.isUndefined(waiting.pollUnsafe());
        assert.isTrue(session.isAlive?.());
        if (toolReturns) {
          yield* run.steer!("finish tool");
          yield* Deferred.await(toolCompleted);
          yield* TestClock.adjust("9 minutes");
          assert.isUndefined(waiting.pollUnsafe());
          yield* TestClock.adjust("1 minute");
        } else {
          yield* TestClock.adjust("3 minutes");
        }
        assert.instanceOf(
          (yield* Fiber.join(waiting).pipe(Effect.flip)).cause,
          CursorWorkerTimeout,
        );
        assert.isFalse(session.isAlive?.());
        yield* session.close;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs a full session out of process with ordered deltas, scope hooks, and clean shutdown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const executable = yield* HostProcess.ExecutablePath;
          const registeredPids: Array<number> = [];
          const unregisteredPids: Array<number> = [];
          const stoppedUnits: Array<string> = [];
          const protocolEvents: Array<string> = [];

          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: executable,
              args: [scriptPath],
              registerProcess: (pid) => {
                registeredPids.push(pid);
                return () => unregisteredPids.push(pid);
              },
            }),
            protocolLoggerFor: () => (event) =>
              Effect.sync(() => {
                protocolEvents.push(event.payload.type);
              }),
          }).pipe(
            Effect.provideService(AgentScope, {
              wrap: ({ command, args, name }) =>
                Effect.succeed({ command, args, unit: `unit-${name}` }),
              oomKilled: () => Effect.succeed(false),
              stop: (unit) =>
                Effect.sync(() => {
                  stoppedUnits.push(unit);
                }),
              hold: () => Effect.void,
              kill: () => Effect.succeed(false),
              controlGroups: Effect.undefined,
              clear: () => Effect.void,
            }),
          );

          const session = yield* runner.open(openInput);
          assert.equal(session.agentId, "agent-worker-1");
          assert.isTrue(session.isAlive?.());
          const otherSession = yield* runner.open({
            ...openInput,
            threadId: ThreadId.make("thread-worker-test-2"),
            providerSessionId: ProviderSessionId.make("provider-session-worker-test-2"),
          });
          yield* otherSession.close;
          assert.isFalse(otherSession.isAlive?.());
          yield* otherSession.ended!;
          assert.isTrue(session.isAlive?.());
          assert.lengthOf(registeredPids, 1);
          assert.deepEqual(unregisteredPids, []);

          const receivedDeltas: Array<string> = [];
          const firstDeltaGate = yield* Deferred.make<void>();
          const startupPhases: Array<string> = [];
          const run = yield* session.send({
            message: "hi",
            onPromptReady: Effect.sync(() => startupPhases.push("prompt ready")),
            onStartupPhase: (phase) => Effect.sync(() => startupPhases.push(phase)),
            onDelta: (update) =>
              Effect.gen(function* () {
                const text = (update as { readonly text?: string }).text ?? "";
                if (text === "early-") {
                  yield* Deferred.succeed(firstDeltaGate, undefined);
                }
                receivedDeltas.push(text);
              }),
          });
          assert.equal(run.runId, "run-worker-1");
          assert.deepEqual(startupPhases, ["prompt ready", "plugins"]);
          yield* Deferred.await(firstDeltaGate);

          const steerOutcome = yield* run.steer!("change course");
          assert.equal(steerOutcome, "complete_delivered");

          const result = yield* run.wait;
          assert.equal(result.status, "finished");
          assert.equal(result.result, "early-late");
          assert.deepEqual(receivedDeltas, ["early-", "late"]);

          const [messagesA, messagesB] = yield* Effect.all(
            [session.listMessages, session.listMessages],
            { concurrency: "unbounded" },
          );
          assert.lengthOf(messagesA, 1);
          assert.lengthOf(messagesB, 1);
          const usage = yield* session.readContextUsage!;
          assert.deepEqual(usage, { usedTokens: 120, maxTokens: 1000 });
          assert.isTrue(yield* session.runCheckpointed!("run-worker-1"));
          assert.isFalse(yield* session.runCheckpointed!("other"));
          const invalidCheckpoint = yield* Effect.flip(
            session.runCheckpointed!("invalid-checkpoint-reply"),
          );
          assert.equal(invalidCheckpoint.method, "agent.run.get");
          yield* session.rewindAfterRun!("run-worker-1");
          yield* session.close;
          assert.isFalse(session.isAlive?.());
          assert.equal(
            (yield* Effect.flip(session.runCheckpointed!("run-worker-1"))).method,
            "agent.run.get",
          );

          assert.deepEqual(unregisteredPids, registeredPids);
          assert.deepEqual(stoppedUnits, ["unit-cursor-sdk"]);
          assert.include(protocolEvents, "agent.open");
          assert.include(protocolEvents, "agent.opened");
          assert.include(protocolEvents, "run.started");
          assert.include(protocolEvents, "interaction.update");
          assert.include(protocolEvents, "run.completed");
          assert.include(protocolEvents, "agent.close");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails run.wait with exit code and stderr when the worker crashes mid-run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const unregistered = yield* Deferred.make<void>();

        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "crash-mid-run" },
            registerProcess: () => () => {
              Deferred.doneUnsafe(unregistered, Exit.void);
            },
          }),
          protocolLoggerFor: () => undefined,
        });

        const session = yield* runner.open(openInput);
        const run = yield* session.send({ message: "hi" });
        const nativeError = yield* Effect.flip(run.nativeWait);
        assert.include(CursorAgentSdk.cursorSdkFailureMessage(nativeError), "code 17");
        const error = yield* Effect.flip(run.wait);
        const msg = CursorAgentSdk.cursorSdkFailureMessage(error);
        assert.include(msg, "code 17");
        assert.notInclude(msg, "fatal worker boom");
        const diagnostic = error.cause instanceof Error ? error.cause.cause : undefined;
        assert.isTrue(
          diagnostic instanceof Error && diagnostic.message.includes("fatal worker boom"),
        );
        // Dead worker scope tears down immediately instead of waiting for sessions to close.
        yield* Deferred.await(unregistered);
        assert.isFalse(session.isAlive?.());
        // The session hears of its worker's death without being closed.
        yield* session.ended!;
        yield* session.close;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "preserves an already-received runDone when the worker exits while onDelta is running",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const executable = yield* HostProcess.ExecutablePath;
          const workerTerminated = yield* Deferred.make<void>();

          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: executable,
              args: [scriptPath],
              env: { FAKE_WORKER_MODE: "exit-after-done" },
            }),
            protocolLoggerFor: () => undefined,
            onWorkerTerminated: () => {
              Deferred.doneUnsafe(workerTerminated, Exit.void);
            },
          });

          const session = yield* runner.open(openInput);
          const deltaStarted = yield* Deferred.make<void>();
          const releaseDelta = yield* Deferred.make<void>();
          const run = yield* session.send({
            message: "hi",
            onDelta: (update) =>
              Effect.gen(function* () {
                if ((update as { readonly text?: string }).text === "early-") {
                  yield* Deferred.succeed(deltaStarted, undefined);
                  yield* Deferred.await(releaseDelta);
                }
              }),
          });
          yield* Deferred.await(deltaStarted);
          yield* Deferred.await(workerTerminated);
          // The callback is still blocked, but the exact run's native result has already arrived.
          const nativeResult = yield* run.nativeWait;
          assert.equal(nativeResult.id, run.runId);
          assert.equal(nativeResult.status, "finished");
          const waiting = yield* Effect.forkChild(run.wait);
          assert.isUndefined(waiting.pollUnsafe());
          yield* Deferred.succeed(releaseDelta, undefined);
          const result = yield* Fiber.join(waiting);
          assert.equal(result.status, "finished");
          assert.equal(result.result, "early-late");
          assert.deepEqual(result, nativeResult);
          yield* session.close;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    ["missing-native-result", "native run result is missing"],
    ["different-native-run", "returned a different run"],
  ] as const)("rejects %s after draining the completed run", ([mode, reason]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: mode },
          }),
          protocolLoggerFor: () => undefined,
        });
        const session = yield* runner.open(openInput);
        const run = yield* session.send({ message: "hi" });
        assert.equal((yield* run.wait).status, "finished");
        const error = yield* Effect.flip(run.nativeWait);
        assert.include(CursorAgentSdk.cursorSdkFailureMessage(error), reason);
        yield* session.close;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("cancels a started run when send is interrupted before handing it off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;
        const startedLogged = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();

        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "cancel" },
          }),
          protocolLoggerFor: () => (event) => {
            if (event.payload.type === "run.started") {
              return Deferred.succeed(startedLogged, undefined).pipe(Effect.andThen(Effect.never));
            }
            if (event.payload.type === "run.cancel" && event.direction === "incoming") {
              return Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid);
            }
            return Effect.void;
          },
        });
        const session = yield* runner.open(openInput);
        const sending = yield* Effect.forkChild(session.send({ message: "hi" }));
        yield* Deferred.await(startedLogged);
        yield* Fiber.interrupt(sending);
        yield* Deferred.await(cancelled);
        yield* session.close;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "closes the session when send is interrupted after transmission before acknowledgment",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const executable = yield* HostProcess.ExecutablePath;
          const receivedByWorker = yield* Deferred.make<void>();

          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: executable,
              args: [scriptPath],
              env: { FAKE_WORKER_MODE: "hang-send" },
            }),
            protocolLoggerFor: () => (event) =>
              event.payload.type === "run.started"
                ? Deferred.succeed(receivedByWorker, undefined).pipe(Effect.asVoid)
                : Effect.void,
          });

          const session = yield* runner.open(openInput);
          assert.isTrue(session.isAlive?.());
          const sending = yield* Effect.forkChild(session.send({ message: "hi" }));
          yield* Deferred.await(receivedByWorker);
          yield* Fiber.interrupt(sending);
          assert.isFalse(session.isAlive?.());
          yield* session.close;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("forwards cancel and runs textGenerate in a disposable child process", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scriptPath = yield* writeFakeWorker;
        const executable = yield* HostProcess.ExecutablePath;

        const cancelRunner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "cancel" },
          }),
          protocolLoggerFor: () => undefined,
        });
        const session = yield* cancelRunner.open(openInput);
        const run = yield* session.send({ message: "hi" });
        yield* run.cancel;
        const cancelled = yield* run.wait;
        assert.equal(cancelled.status, "cancelled");
        yield* session.close;

        let textGenUnregistered = false;
        const textGenRunner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: executable,
            args: [scriptPath],
            env: { FAKE_WORKER_MODE: "rate-limit-text" },
            registerProcess: () => () => {
              textGenUnregistered = true;
            },
          }),
          protocolLoggerFor: () => undefined,
        });
        const textResult = yield* textGenRunner.textGenerate!({
          prompt: "title",
          apiKey: "key",
          model: { id: "default" },
          cwd: "/tmp",
          stateRoot: "/tmp",
        });
        assert.equal(textResult.status, "error");
        assert.isTrue(CursorAgentSdk.isCursorUsageLimitError(textResult.error));
        assert.isTrue(textGenUnregistered);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "settles active runs on a closed session without disrupting peer sessions on the shared worker",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const executable = yield* HostProcess.ExecutablePath;
          const registeredPids: Array<number> = [];

          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: executable,
              args: [scriptPath],
              env: { FAKE_WORKER_MODE: "cancel" },
              registerProcess: (pid) => {
                registeredPids.push(pid);
                return () => {};
              },
            }),
            protocolLoggerFor: () => undefined,
          });

          const sessionA = yield* runner.open(openInput);
          const sessionB = yield* runner.open({
            ...openInput,
            threadId: ThreadId.make("thread-worker-test-peer"),
            providerSessionId: ProviderSessionId.make("provider-session-worker-test-peer"),
          });
          assert.lengthOf(registeredPids, 1);

          // Start a run on sessionA that stays pending, then close sessionA while sessionB keeps the worker alive.
          const runA = yield* sessionA.send({ message: "hi" });
          const waitA = yield* Effect.forkChild(Effect.flip(runA.wait));
          yield* sessionA.close;
          const errorA = yield* Fiber.join(waitA);
          assert.include(CursorAgentSdk.cursorSdkFailureMessage(errorA), "closed");
          assert.isFalse(sessionA.isAlive?.());
          assert.isTrue(sessionB.isAlive?.());
          assert.lengthOf(yield* sessionB.listMessages, 1);
          yield* sessionB.close;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("publishes the closed shell roster only after queued starts are delivered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
          resolveLaunch: Effect.succeed({
            command: yield* HostProcess.ExecutablePath,
            args: [yield* writeFakeWorker],
            env: { FAKE_WORKER_MODE: "background-roster-barrier" },
          }),
          protocolLoggerFor: () => undefined,
        });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const session = yield* runner.open(openInput);
        const run = yield* session.send({
          message: "held callback",
          onBackgroundShell: () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        });
        yield* Deferred.await(entered);
        assert.equal((yield* run.nativeWait).status, "finished");
        assert.isFalse(yield* run.backgroundShellRosterClosed ?? Effect.succeed(false));
        const waiting = yield* run.wait.pipe(Effect.forkChild({ startImmediately: true }));
        assert.isUndefined(waiting.pollUnsafe());
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.join(waiting)).status, "finished");
        assert.isTrue(yield* run.backgroundShellRosterClosed ?? Effect.succeed(false));
        yield* session.close;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "keeps late shell events and worker-loss cleanup with the original Cursor send over IPC",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scriptPath = yield* writeFakeWorker;
          const executable = yield* HostProcess.ExecutablePath;

          const runner = yield* CursorAgentSdkProcessRunner.makeCursorAgentSdkProcessRunner({
            resolveLaunch: Effect.succeed({
              command: executable,
              args: [scriptPath],
              env: { FAKE_WORKER_MODE: "background-shell" },
            }),
            protocolLoggerFor: () => undefined,
          });

          const events: Array<object> = [];
          const owners: string[] = [];
          const startedFirst = yield* Deferred.make<() => void>();
          const bothEnded = yield* Deferred.make<void>();
          const releaseFirstListener = yield* Deferred.make<void>();
          let endedCount = 0;
          const recordShell = (owner: string, event: CursorAgentSdk.CursorBackgroundShellEvent) =>
            Effect.gen(function* () {
              owners.push(owner);
              if (event.type === "started") {
                const { stop, ...started } = event;
                events.push(started);
                if (event.id === "sh-1") {
                  yield* Deferred.succeed(startedFirst, stop);
                  yield* Deferred.await(releaseFirstListener);
                }
                return;
              }
              events.push(event);
              endedCount += 1;
              if (endedCount === 2) yield* Deferred.succeed(bothEnded, undefined);
            });

          const session = yield* runner.open(openInput);
          const run = yield* session.send({
            message: "watch it",
            onBackgroundShell: (event) => recordShell("first", event),
          });
          yield* run.wait;

          // The SDK iterator's ended event lacks exit proof. Worker loss then retires sh-2 too.
          const stopFirst = yield* Deferred.await(startedFirst);
          const next = yield* session.send({
            message: "next send",
            onBackgroundShell: (event) => recordShell("second", event),
          });
          yield* next.wait;
          yield* Deferred.succeed(releaseFirstListener, undefined);
          stopFirst();
          yield* Deferred.await(bothEnded);

          assert.deepEqual(owners, ["first", "first", "first", "first"]);
          assert.deepEqual(events, [
            { type: "started", id: "sh-1", pid: 4101, command: "sleep 60" },
            { type: "started", id: "sh-2", pid: 4102, command: "tail -f" },
            {
              type: "ended",
              id: "sh-1",
              pid: 4101,
              command: "sleep 60",
              completionUnconfirmed: true,
              stopped: true,
              exitCode: undefined,
              outputPath: undefined,
            },
            {
              type: "ended",
              id: "sh-2",
              pid: 4102,
              command: "tail -f",
              completionUnconfirmed: true,
              stopped: true,
              exitCode: undefined,
              outputPath: undefined,
            },
          ]);
          yield* session.close;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
