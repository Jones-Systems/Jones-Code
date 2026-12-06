import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpMcpOverAcpBridge } from "../server/mcpOverAcpBridge.ts";
import { ACP_MCP_PROTOCOL_CALL_TIMEOUT, ACP_MCP_TOOL_CALL_TIMEOUT } from "./mcpActiveCall.ts";

const encoder = new TextEncoder();
const PROTOCOL_MILLIS = Duration.toMillis(ACP_MCP_PROTOCOL_CALL_TIMEOUT);
const TOOL_CALL_MILLIS = Duration.toMillis(ACP_MCP_TOOL_CALL_TIMEOUT);

interface SentMessage {
  readonly id?: number;
  readonly method: string;
  readonly params?: unknown;
}

const sentMessage = (init: RequestInit | undefined): SentMessage =>
  JSON.parse(String(init?.body)) as SentMessage;

const jsonReply = (id: unknown, result: unknown): Response =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
  });

/** An SSE response whose server never closes the stream, as a held-open MCP response does. */
const openSseResponse = (frames: ReadonlyArray<unknown>, onCancel: () => void): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        }
      },
      cancel: onCancel,
    }),
    { headers: { "content-type": "text/event-stream", "mcp-session-id": "session-42" } },
  );

describe("MCP-over-ACP active call deadlines", () => {
  it.effect("delivers a reply on an open SSE stream without waiting for the stream to end", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const progress = { jsonrpc: "2.0", method: "notifications/progress", params: {} };
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const message = sentMessage(init);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          return openSseResponse(
            [progress, { jsonrpc: "2.0", id: message.id, result: { content: [] } }],
            () => Deferred.doneUnsafe(cancelled, Effect.void),
          );
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });

      const result = yield* bridge.message({
        connectionId,
        method: "tools/call",
        params: { name: "task_status" },
      });

      expect(result).toEqual({ content: [] });
      // No clock moved and the server never ended the stream, so the reply ended the read.
      yield* Deferred.await(cancelled);
    }),
  );

  it.effect("answers the client's request, not a server request that reuses its id", () =>
    Effect.gen(function* () {
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const message = sentMessage(init);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          return openSseResponse(
            [
              { jsonrpc: "2.0", id: message.id, method: "ping" },
              { jsonrpc: "2.0", id: message.id, result: { answered: true } },
            ],
            () => undefined,
          );
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });

      expect(yield* bridge.message({ connectionId, method: "tools/list" })).toEqual({
        answered: true,
      });
    }),
  );

  it.effect(
    "fails a stalled initialize at its deadline and releases the call queued behind it",
    () =>
      Effect.gen(function* () {
        const initializeSignal = yield* Deferred.make<AbortSignal | undefined>();
        const fetched: Array<string> = [];
        const bridge = yield* makeAcpMcpOverAcpBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          allocateConnectionId: Effect.succeed("connection-1"),
          fetchImplementation: (_url, init) => {
            const message = sentMessage(init);
            fetched.push(message.method);
            if (message.method === "initialize") {
              Deferred.doneUnsafe(initializeSignal, Effect.succeed(init?.signal ?? undefined));
              return new Promise<Response>(() => {});
            }
            return Promise.resolve(jsonReply(message.id, { tools: [] }));
          },
        });
        const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
        const initialize = yield* bridge
          .message({ connectionId, method: "initialize" })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        const signal = yield* Deferred.await(initializeSignal);
        const queued = yield* bridge
          .message({ connectionId, method: "tools/list" })
          .pipe(Effect.forkChild({ startImmediately: true }));

        yield* TestClock.adjust(Duration.millis(PROTOCOL_MILLIS - 1));
        expect(initialize.pollUnsafe()).toBeUndefined();
        expect(queued.pollUnsafe()).toBeUndefined();
        expect(signal?.aborted).toBe(false);
        expect(fetched).toEqual(["initialize"]);

        yield* TestClock.adjust("1 millis");
        const failure = yield* Fiber.join(initialize);
        expect(failure.message).toContain("initialize had no reply after 1m");
        expect(failure.message).toContain("No tool ran");
        expect(signal?.aborted).toBe(true);
        // The barrier is released, so the queued call runs instead of waiting behind a dead initialize.
        expect(yield* Fiber.join(queued)).toEqual({ tools: [] });
        expect(fetched).toEqual(["initialize", "tools/list"]);
      }),
  );

  it.effect("reports an unknown outcome for a tool call whose POST never answers", () =>
    Effect.gen(function* () {
      const toolSignal = yield* Deferred.make<AbortSignal | undefined>();
      const fetched: Array<string> = [];
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          const message = sentMessage(init);
          fetched.push(message.method);
          if (message.method === "initialize") {
            return Promise.resolve(jsonReply(message.id, { protocolVersion: "2025-06-18" }));
          }
          Deferred.doneUnsafe(toolSignal, Effect.succeed(init?.signal ?? undefined));
          return new Promise<Response>(() => {});
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });
      const call = yield* bridge
        .message({
          connectionId,
          method: "tools/call",
          params: { name: "thread_send", arguments: {} },
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      const signal = yield* Deferred.await(toolSignal);

      // A tool call outlasts the protocol deadline: the server may be waiting on a person.
      yield* TestClock.adjust(Duration.millis(PROTOCOL_MILLIS * 2));
      expect(call.pollUnsafe()).toBeUndefined();
      expect(signal?.aborted).toBe(false);

      yield* TestClock.adjust(Duration.millis(TOOL_CALL_MILLIS));
      const failure = yield* Fiber.join(call);
      expect(failure.message).toContain('tool call "thread_send" had no reply');
      expect(failure.message).toContain("may or may not have run");
      expect(failure.message).toContain("not retried");
      expect(signal?.aborted).toBe(true);
      // The bridge never resent the call.
      expect(fetched).toEqual(["initialize", "tools/call"]);
    }),
  );

  it.effect("closes an open stream that never carries the reply at the tool call deadline", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const progressDelivered = yield* Deferred.make<void>();
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const message = sentMessage(init);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          Deferred.doneUnsafe(progressDelivered, Effect.void);
          return openSseResponse(
            [{ jsonrpc: "2.0", method: "notifications/progress", params: {} }],
            () => Deferred.doneUnsafe(cancelled, Effect.void),
          );
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });
      const call = yield* bridge
        .message({ connectionId, method: "tools/call", params: { name: "t3_thread_wait" } })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(progressDelivered);

      yield* TestClock.adjust(Duration.millis(TOOL_CALL_MILLIS - 1));
      expect(call.pollUnsafe()).toBeUndefined();
      expect(yield* Deferred.isDone(cancelled)).toBe(false);

      yield* TestClock.adjust("1 millis");
      const failure = yield* Fiber.join(call);
      expect(failure.message).toContain("may or may not have run");
      yield* Deferred.await(cancelled);
    }),
  );

  it.effect(
    "stops a pending tool call on Stop, aborts its fetch and reports an unknown outcome",
    () =>
      Effect.gen(function* () {
        const toolSignal = yield* Deferred.make<AbortSignal | undefined>();
        const bridge = yield* makeAcpMcpOverAcpBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          allocateConnectionId: Effect.succeed("connection-1"),
          fetchImplementation: (_url, init) => {
            const message = sentMessage(init);
            if (message.method === "initialize") {
              return Promise.resolve(jsonReply(message.id, { protocolVersion: "2025-06-18" }));
            }
            Deferred.doneUnsafe(toolSignal, Effect.succeed(init?.signal ?? undefined));
            return new Promise<Response>(() => {});
          },
        });
        const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
        yield* bridge.message({ connectionId, method: "initialize" });
        const call = yield* bridge
          .message({ connectionId, method: "tools/call", params: { name: "t3_thread_wait" } })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        const signal = yield* Deferred.await(toolSignal);
        expect(signal?.aborted).toBe(false);

        yield* bridge.stopCalls;

        const failure = yield* Fiber.join(call);
        expect(failure.message).toContain("The MCP tool call was stopped");
        expect(failure.message).toContain("Whether the tool ran is unknown");
        expect(signal?.aborted).toBe(true);
      }),
  );

  it.effect("closes the response body when the caller interrupts a wait on an open stream", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const fetchStarted = yield* Deferred.make<void>();
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const message = sentMessage(init);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          Deferred.doneUnsafe(fetchStarted, Effect.void);
          // With no queue, the body is pulled only once the bridge is waiting on a read.
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                pull: () => {
                  Deferred.doneUnsafe(reading, Effect.void);
                },
                cancel: () => {
                  Deferred.doneUnsafe(cancelled, Effect.void);
                },
              },
              { highWaterMark: 0 },
            ),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });
      const call = yield* bridge
        .message({ connectionId, method: "tools/call", params: { name: "t3_thread_wait" } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(fetchStarted);
      yield* Deferred.await(reading);

      // The response headers are in, so no signal is left to abort; closing the body ends the request.
      yield* Fiber.interrupt(call);

      yield* Deferred.await(cancelled);
    }),
  );
});
