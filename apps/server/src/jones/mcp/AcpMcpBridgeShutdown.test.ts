// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeStream from "node:stream";

import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { mcpToolSession, runAcpMcpStdioBridge } from "../../mcp/AcpMcpStdioBridge.ts";
import * as AcpMcpBridgeShutdown from "./AcpMcpBridgeShutdown.ts";

const DRAIN_GRACE_MILLIS = Duration.toMillis(AcpMcpBridgeShutdown.ACP_MCP_BRIDGE_DRAIN_GRACE);
const TERMINATE_MILLIS = Duration.toMillis(AcpMcpBridgeShutdown.ACP_MCP_SESSION_TERMINATE_TIMEOUT);

// Real I/O such as a stream ending is not driven by the test clock, so give it a few turns.
const turnsOfTheEventLoop = Effect.forEach(
  [0, 1, 2, 3, 4, 5],
  () => Effect.promise(() => Promise.resolve()).pipe(Effect.andThen(Effect.yieldNow)),
  { discard: true },
);

const neverAnswers =
  (started: Deferred.Deferred<AbortSignal | undefined>) =>
  (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };

it.effect("drains requests that finish within the grace and interrupts the rest", () =>
  Effect.gen(function* () {
    const quick = yield* Effect.sleep("1 second").pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const stalled = yield* Effect.never.pipe(Effect.forkChild({ startImmediately: true }));
    const drained = yield* Deferred.make<void>();
    yield* AcpMcpBridgeShutdown.drainInFlightRequests([quick, stalled]).pipe(
      Effect.ensuring(Deferred.succeed(drained, undefined)),
      Effect.forkChild({ startImmediately: true }),
    );

    yield* TestClock.adjust(Duration.millis(DRAIN_GRACE_MILLIS - 1));
    assert.isFalse(yield* Deferred.isDone(drained));

    yield* TestClock.adjust("1 millis");
    yield* Deferred.await(drained);
    assert.isTrue(Exit.isSuccess(yield* Fiber.await(quick)), "the quick request finished");
    const stopped = yield* Fiber.await(stalled);
    assert.isTrue(
      Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause),
      "the stalled request was interrupted",
    );
  }),
);

it.effect("exits after stdin closes even though an in-flight request never completes", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal | undefined>();
    const finished = yield* Deferred.make<void>();
    const input = new NodeStream.PassThrough();
    const ended = new Promise<void>((resolve) => input.once("end", resolve));
    const bridge = yield* runAcpMcpStdioBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      input,
      output: { write: () => undefined },
      fetchImplementation: neverAnswers(started),
    }).pipe(
      Effect.ensuring(Deferred.succeed(finished, undefined)),
      Effect.forkChild({ startImmediately: true }),
    );

    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    const signal = yield* Deferred.await(started);
    yield* Effect.promise(() => ended);
    yield* turnsOfTheEventLoop;

    // The caller is gone, but the request gets its grace first.
    yield* TestClock.adjust(Duration.millis(DRAIN_GRACE_MILLIS - 1));
    assert.isFalse(yield* Deferred.isDone(finished));
    assert.isFalse(signal?.aborted);

    for (let second = 0; second < 10 && !(yield* Deferred.isDone(finished)); second += 1) {
      yield* TestClock.adjust("1 second");
    }
    yield* Fiber.join(bridge);
    assert.isTrue(signal?.aborted, "the stalled request was aborted");
  }),
);

it.effect("leaves the bridge running while stdin is open and a request is still pending", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal | undefined>();
    const finished = yield* Deferred.make<void>();
    const input = new NodeStream.PassThrough();
    const bridge = yield* runAcpMcpStdioBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      input,
      output: { write: () => undefined },
      fetchImplementation: neverAnswers(started),
    }).pipe(
      Effect.ensuring(Deferred.succeed(finished, undefined)),
      Effect.forkChild({ startImmediately: true }),
    );

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    const signal = yield* Deferred.await(started);
    yield* TestClock.adjust(Duration.millis(DRAIN_GRACE_MILLIS * 10));
    assert.isFalse(yield* Deferred.isDone(finished));
    assert.isFalse(signal?.aborted);
    yield* Fiber.interrupt(bridge);
  }),
);

it.effect("returns a finished tool call even though ending its session never answers", () =>
  Effect.gen(function* () {
    const deleteStarted = yield* Deferred.make<AbortSignal | undefined>();
    const finished = yield* Deferred.make<void>();
    const fetchImplementation = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === "DELETE") return neverAnswers(deleteStarted)(url, init);
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result:
            message.method === "initialize"
              ? { protocolVersion: "2025-06-18" }
              : { content: [{ type: "text", text: "done" }] },
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    };
    const call = yield* mcpToolSession({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      clientName: "t3-code-acp-cli",
      fetchImplementation,
    }).pipe(
      Effect.flatMap((session) => session.call("task_status", {})),
      Effect.scoped,
      Effect.ensuring(Deferred.succeed(finished, undefined)),
      Effect.forkChild({ startImmediately: true }),
    );

    const signal = yield* Deferred.await(deleteStarted);
    yield* turnsOfTheEventLoop;
    yield* TestClock.adjust(Duration.millis(TERMINATE_MILLIS - 1));
    assert.isFalse(yield* Deferred.isDone(finished));
    assert.isFalse(signal?.aborted);

    for (let second = 0; second < 10 && !(yield* Deferred.isDone(finished)); second += 1) {
      yield* TestClock.adjust("1 second");
    }
    const result = yield* Fiber.join(call);
    assert.deepEqual(result, { content: [{ type: "text", text: "done" }] });
    assert.isTrue(signal?.aborted, "the stalled DELETE was aborted");
  }),
);
