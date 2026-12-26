// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import {
  ACP_MCP_PROTOCOL_CALL_TIMEOUT,
  ACP_MCP_TOOL_CALL_TIMEOUT,
} from "@t3tools/provider-acp/jones/mcpActiveCall";

import { mcpToolSession, runAcpMcpStdioBridge } from "../../mcp/AcpMcpStdioBridge.ts";

const encoder = new TextEncoder();
const PROTOCOL_MILLIS = Duration.toMillis(ACP_MCP_PROTOCOL_CALL_TIMEOUT);
const TOOL_CALL_MILLIS = Duration.toMillis(ACP_MCP_TOOL_CALL_TIMEOUT);

interface SentMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly result?: unknown;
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

/** An SSE response that stays silent until the bridge waits on a read of its body. */
const silentSseResponse = (hooks: { readonly onRead: () => void; readonly onCancel: () => void }) =>
  new Response(
    new ReadableStream<Uint8Array>(
      { pull: hooks.onRead, cancel: hooks.onCancel },
      { highWaterMark: 0 },
    ),
    { headers: { "content-type": "text/event-stream", "mcp-session-id": "session-42" } },
  );

const startStdioBridge = (
  fetchImplementation: (url: string, init?: RequestInit) => Promise<Response>,
) =>
  Effect.gen(function* () {
    const input = new NodeStream.PassThrough();
    const output = yield* Queue.unbounded<{
      readonly id?: unknown;
      readonly method?: string;
      readonly result?: unknown;
      readonly error?: { readonly code: number; readonly message: string };
    }>();
    const bridge = yield* runAcpMcpStdioBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      input,
      output: {
        write: (chunk) => {
          Queue.offerUnsafe(output, JSON.parse(chunk));
        },
      },
      fetchImplementation,
    }).pipe(Effect.forkChild({ startImmediately: true }));
    const send = (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    };
    return { input, output, bridge, send };
  });

describe("stdio bridge active call deadlines", () => {
  it.effect("ends the initialize barrier at its reply, not when the server closes the stream", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const fetched: Array<string> = [];
      const { input, output, bridge, send } = yield* startStdioBridge(async (_url, init) => {
        const message = sentMessage(init);
        fetched.push(message.method ?? "reply");
        if (message.method === "initialize") {
          return openSseResponse(
            [{ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } }],
            () => Deferred.doneUnsafe(cancelled, Effect.void),
          );
        }
        return jsonReply(message.id, { tools: [] });
      });

      send({ jsonrpc: "2.0", id: 1, method: "initialize" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });

      // No clock moved, so the queued call ran because the reply released the barrier.
      expect(yield* Queue.take(output)).toMatchObject({
        id: 1,
        result: { protocolVersion: "2025-06-18" },
      });
      expect(yield* Queue.take(output)).toMatchObject({ id: 2, result: { tools: [] } });
      expect(fetched).toEqual(["initialize", "tools/list"]);
      yield* Deferred.await(cancelled);
      input.end();
      yield* Fiber.join(bridge);
    }),
  );

  it.effect(
    "fails a stalled initialize at its deadline and releases the calls queued behind it",
    () =>
      Effect.gen(function* () {
        const initializeSignal = yield* Deferred.make<AbortSignal | undefined>();
        const fetched: Array<string> = [];
        const { input, output, bridge, send } = yield* startStdioBridge((_url, init) => {
          const message = sentMessage(init);
          fetched.push(message.method ?? "reply");
          if (message.method === "initialize") {
            Deferred.doneUnsafe(initializeSignal, Effect.succeed(init?.signal ?? undefined));
            return new Promise<Response>(() => {});
          }
          return Promise.resolve(jsonReply(message.id, { tools: [] }));
        });

        send({ jsonrpc: "2.0", id: 1, method: "initialize" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const signal = yield* Deferred.await(initializeSignal);

        yield* TestClock.adjust(Duration.millis(PROTOCOL_MILLIS - 1));
        expect(yield* Queue.size(output)).toBe(0);
        expect(signal?.aborted).toBe(false);
        expect(fetched).toEqual(["initialize"]);

        yield* TestClock.adjust("1 millis");
        const failed = yield* Queue.take(output);
        expect(failed).toMatchObject({ id: 1, error: { code: -32603 } });
        expect(failed.error?.message).toContain("initialize had no reply after 1m");
        expect(signal?.aborted).toBe(true);
        // The queued call is no longer wedged behind the dead initialize.
        expect(yield* Queue.take(output)).toMatchObject({ id: 2, result: { tools: [] } });
        expect(fetched).toEqual(["initialize", "tools/list"]);
        input.end();
        yield* Fiber.join(bridge);
      }),
  );

  it.effect(
    "finishes a tool call at its reply on an open stream so stdin close need not wait",
    () =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const { input, output, bridge, send } = yield* startStdioBridge(async (_url, init) => {
          const message = sentMessage(init);
          return openSseResponse(
            [
              { jsonrpc: "2.0", method: "notifications/progress", params: {} },
              { jsonrpc: "2.0", id: message.id, result: { content: [] } },
            ],
            () => Deferred.doneUnsafe(cancelled, Effect.void),
          );
        });

        send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "task_status" } });
        expect(yield* Queue.take(output)).toMatchObject({ method: "notifications/progress" });
        expect(yield* Queue.take(output)).toMatchObject({ id: 7, result: { content: [] } });
        yield* Deferred.await(cancelled);

        // The request is finished, so closing stdin ends the bridge without the drain grace.
        input.end();
        yield* Fiber.join(bridge);
      }),
  );

  it.effect(
    "lets a tool call wait past the protocol deadline, then reports an unknown outcome",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();
        const { input, output, bridge, send } = yield* startStdioBridge(async (_url, init) => {
          const message = sentMessage(init);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          return silentSseResponse({
            onRead: () => Deferred.doneUnsafe(reading, Effect.void),
            onCancel: () => Deferred.doneUnsafe(cancelled, Effect.void),
          });
        });
        send({ jsonrpc: "2.0", id: 1, method: "initialize" });
        expect(yield* Queue.take(output)).toMatchObject({ id: 1 });

        send({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "delegate_task", arguments: { mode: "wait" } },
        });
        yield* Deferred.await(reading);
        yield* TestClock.adjust(Duration.millis(PROTOCOL_MILLIS * 2));
        expect(yield* Queue.size(output)).toBe(0);

        yield* TestClock.adjust(Duration.millis(TOOL_CALL_MILLIS - PROTOCOL_MILLIS * 2 - 1));
        expect(yield* Queue.size(output)).toBe(0);
        expect(yield* Deferred.isDone(cancelled)).toBe(false);

        yield* TestClock.adjust("1 millis");
        const failed = yield* Queue.take(output);
        expect(failed).toMatchObject({ id: 8, error: { code: -32603 } });
        expect(failed.error?.message).toContain('tool call "delegate_task" had no reply');
        expect(failed.error?.message).toContain("may or may not have run");
        expect(failed.error?.message).toContain("not retried");
        yield* Deferred.await(cancelled);
        input.end();
        yield* Fiber.join(bridge);
      }),
  );

  it.effect("aborts a tool call POST that never answers when the bridge is interrupted", () =>
    Effect.gen(function* () {
      const toolSignal = yield* Deferred.make<AbortSignal | undefined>();
      const { bridge, send } = yield* startStdioBridge((_url, init) => {
        Deferred.doneUnsafe(toolSignal, Effect.succeed(init?.signal ?? undefined));
        return new Promise<Response>(() => {});
      });

      send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "t3_thread_wait" } });
      const signal = yield* Deferred.await(toolSignal);
      expect(signal?.aborted).toBe(false);

      yield* Fiber.interrupt(bridge);

      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("closes an open response body when the bridge is interrupted mid-wait", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const { bridge, send } = yield* startStdioBridge(async () =>
        silentSseResponse({
          onRead: () => Deferred.doneUnsafe(reading, Effect.void),
          onCancel: () => Deferred.doneUnsafe(cancelled, Effect.void),
        }),
      );

      send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "t3_thread_wait" } });
      yield* Deferred.await(reading);

      yield* Fiber.interrupt(bridge);

      yield* Deferred.await(cancelled);
    }),
  );
});

describe("terminal fallback session active call deadlines", () => {
  const session = (
    fetchImplementation: (url: string, init?: RequestInit) => Promise<Response>,
    clientName = "t3-code-acp-cli",
  ) =>
    mcpToolSession({
      endpoint: "http://127.0.0.1:1/mcp",
      authorization: "Bearer bridge-test",
      clientName,
      fetchImplementation,
    });

  it.effect(
    "returns the tool result at its reply on an open stream and answers a server ping",
    () =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const sent: Array<SentMessage> = [];
        const result = yield* session(async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = sentMessage(init);
          sent.push(message);
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return openSseResponse(
            [
              { jsonrpc: "2.0", id: "server-ping", method: "ping" },
              {
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: "ok" }] },
              },
            ],
            () => Deferred.doneUnsafe(cancelled, Effect.void),
          );
        }).pipe(
          Effect.flatMap((opened) => opened.call("task_status", {})),
          Effect.scoped,
        );

        // No clock moved and the server never ended the stream, so the reply ended the read.
        expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
        expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
        yield* Deferred.await(cancelled);
      }),
  );

  it.effect(
    "fails a stalled initialize at its deadline, aborts the fetch and leaves no session",
    () =>
      Effect.gen(function* () {
        const initializeSignal = yield* Deferred.make<AbortSignal | undefined>();
        const methods: Array<string> = [];
        const opening = yield* session((_url, init) => {
          methods.push(
            init?.method === "DELETE" ? "DELETE" : (sentMessage(init).method ?? "reply"),
          );
          Deferred.doneUnsafe(initializeSignal, Effect.succeed(init?.signal ?? undefined));
          return new Promise<Response>(() => {});
        }).pipe(
          Effect.scoped,
          Effect.asVoid,
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        const signal = yield* Deferred.await(initializeSignal);

        yield* TestClock.adjust(Duration.millis(PROTOCOL_MILLIS - 1));
        expect(opening.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 millis");
        const failure = yield* Fiber.join(opening);
        expect(failure.message).toContain("initialize had no reply after 1m");
        expect(failure.message).toContain("No tool ran");
        expect(signal?.aborted).toBe(true);
        // The server never opened a session, so there is nothing to end.
        expect(methods).toEqual(["initialize"]);
      }),
  );

  it.effect(
    "reports an unknown outcome for a tool call with no reply and still ends the session",
    () =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const methods: Array<string> = [];
        const call = yield* session(async (_url, init) => {
          if (init?.method === "DELETE") {
            methods.push("DELETE");
            return new Response(null, { status: 204 });
          }
          const message = sentMessage(init);
          methods.push(message.method ?? "reply");
          if (message.method === "initialize") {
            return jsonReply(message.id, { protocolVersion: "2025-06-18" });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return silentSseResponse({
            onRead: () => Deferred.doneUnsafe(reading, Effect.void),
            onCancel: () => Deferred.doneUnsafe(cancelled, Effect.void),
          });
        }).pipe(
          Effect.flatMap((opened) => opened.call("delegate_task", { mode: "wait" })),
          Effect.scoped,
          Effect.asVoid,
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(reading);

        yield* TestClock.adjust(Duration.millis(TOOL_CALL_MILLIS - 1));
        expect(call.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 millis");
        const failure = yield* Fiber.join(call);
        expect(failure.message).toContain('tool call "delegate_task" had no reply');
        expect(failure.message).toContain("may or may not have run");
        expect(failure.message).toContain("not retried");
        yield* Deferred.await(cancelled);
        // The call was sent once and never resent; the session it opened is still ended.
        expect(methods).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/call",
          "DELETE",
        ]);
      }),
  );

  it.effect("closes an open response body when the caller interrupts a pending tool call", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const call = yield* session(async (_url, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        const message = sentMessage(init);
        if (message.method === "initialize") {
          return jsonReply(message.id, { protocolVersion: "2025-06-18" });
        }
        if (message.method !== "tools/call") return new Response(null, { status: 202 });
        return silentSseResponse({
          onRead: () => Deferred.doneUnsafe(reading, Effect.void),
          onCancel: () => Deferred.doneUnsafe(cancelled, Effect.void),
        });
      }).pipe(
        Effect.flatMap((opened) => opened.call("t3_thread_wait", {})),
        Effect.scoped,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(reading);

      yield* Fiber.interrupt(call);

      yield* Deferred.await(cancelled);
    }),
  );
});
