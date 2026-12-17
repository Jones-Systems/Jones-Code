import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { responsePayloads } from "@t3tools/shared/mcpResponsePayloads";

import {
  ACP_MCP_PROTOCOL_CALL_TIMEOUT,
  ACP_MCP_TOOL_CALL_TIMEOUT,
  boundActiveMcpCall,
  callDeadline,
  expectedReplyId,
  isReplyTo,
  stoppedCallMessage,
  unansweredCallMessage,
  untilReply,
} from "./mcpActiveCall.ts";

const encoder = new TextEncoder();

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
    { headers: { "content-type": "text/event-stream" } },
  );

const toolCall = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name: "delegate_task", arguments: { mode: "wait" } },
};
const progress = { jsonrpc: "2.0", method: "notifications/progress", params: {} };
const reply = { jsonrpc: "2.0", id: 7, result: { content: [] } };

describe("matching a reply to its request", () => {
  it("accepts the response with the request's id and nothing else", () => {
    expect(isReplyTo(reply, 7)).toBe(true);
    expect(isReplyTo({ jsonrpc: "2.0", id: 7, error: { code: -1, message: "no" } }, 7)).toBe(true);
    expect(isReplyTo(reply, 8)).toBe(false);
    expect(isReplyTo(reply, "7")).toBe(false);
    expect(isReplyTo(progress, 7)).toBe(false);
    expect(isReplyTo(null, 7)).toBe(false);
    // A server request may reuse the id; it asks the client something and answers nothing.
    expect(isReplyTo({ jsonrpc: "2.0", id: 7, method: "ping" }, 7)).toBe(false);
    expect(isReplyTo([progress, reply], 7)).toBe(true);
  });

  it("expects a reply only for a request", () => {
    expect(expectedReplyId(toolCall)).toBe(7);
    expect(expectedReplyId({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe(
      undefined,
    );
    // A reply to a server request carries an id but expects no answer.
    expect(expectedReplyId({ jsonrpc: "2.0", id: "server-1", result: {} })).toBe(undefined);
    expect(expectedReplyId("not a message")).toBe(undefined);
  });
});

describe("untilReply", () => {
  it.effect("ends an open SSE response at its reply and closes the body", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const response = openSseResponse([progress, reply], () =>
        Deferred.doneUnsafe(cancelled, Effect.void),
      );

      const payloads = yield* Stream.runCollect(
        untilReply(responsePayloads(response, String), toolCall),
      );

      expect([...payloads]).toEqual([progress, reply]);
      yield* Deferred.await(cancelled);
    }),
  );

  it.effect("skips a server request that reuses the id and keeps reading to the reply", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const serverPing = { jsonrpc: "2.0", id: 7, method: "ping" };
      const response = openSseResponse([serverPing, reply], () =>
        Deferred.doneUnsafe(cancelled, Effect.void),
      );

      const payloads = yield* Stream.runCollect(
        untilReply(responsePayloads(response, String), toolCall),
      );

      expect([...payloads]).toEqual([serverPing, reply]);
      yield* Deferred.await(cancelled);
    }),
  );

  it.effect("keeps ordinary JSON, empty acknowledgements and notification streams whole", () =>
    Effect.gen(function* () {
      const json = yield* Stream.runCollect(
        untilReply(responsePayloads(Response.json(reply), String), toolCall),
      );
      expect([...json]).toEqual([reply]);

      const accepted = yield* Stream.runCollect(
        untilReply(responsePayloads(new Response(null, { status: 202 }), String), toolCall),
      );
      expect([...accepted]).toEqual([]);

      // A notification expects no reply, so its response is read to the end.
      const notificationStream = new Response(
        `data: ${JSON.stringify(progress)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
      const drained = yield* Stream.runCollect(
        untilReply(responsePayloads(notificationStream, String), {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      );
      expect([...drained]).toEqual([progress, reply]);
    }),
  );
});

describe("active call deadlines", () => {
  it("gives a tool call a deadline that outlasts the longest server-side wait", () => {
    expect(callDeadline(toolCall)).toBe(ACP_MCP_TOOL_CALL_TIMEOUT);
    expect(callDeadline({ jsonrpc: "2.0", id: 1, method: "initialize" })).toBe(
      ACP_MCP_PROTOCOL_CALL_TIMEOUT,
    );
    expect(callDeadline({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(
      ACP_MCP_PROTOCOL_CALL_TIMEOUT,
    );
    // request_secret waits up to an hour for the owner, and the call must still be answerable.
    expect(Duration.toMillis(ACP_MCP_TOOL_CALL_TIMEOUT)).toBeGreaterThan(
      Duration.toMillis(Duration.hours(1)),
    );
    expect(callDeadline(toolCall, { toolCall: "2 seconds", protocol: "1 second" })).toBe(
      "2 seconds",
    );
  });

  it.effect("interrupts a stalled initialize at the protocol deadline", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const stalled = Effect.never.pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined)));
      const call = yield* boundActiveMcpCall(
        { jsonrpc: "2.0", id: 1, method: "initialize" },
        stalled,
        { onDeadline: (message) => ({ message }) },
      ).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust(
        Duration.millis(Duration.toMillis(ACP_MCP_PROTOCOL_CALL_TIMEOUT) - 1),
      );
      expect(call.pollUnsafe()).toBeUndefined();
      expect(yield* Deferred.isDone(interrupted)).toBe(false);

      yield* TestClock.adjust("1 millis");
      const failure = yield* Fiber.join(call);
      expect(failure.message).toContain("initialize had no reply after 1m");
      expect(failure.message).toContain("No tool ran");
      yield* Deferred.await(interrupted);
    }),
  );

  it.effect("lets a tool call wait past the protocol deadline and interrupts it at its own", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const stalled = Effect.never.pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined)));
      const call = yield* boundActiveMcpCall(toolCall, stalled, {
        onDeadline: (message) => ({ message }),
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust(Duration.hours(1));
      expect(call.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust(Duration.millis(Duration.toMillis(Duration.minutes(5))));
      const failure = yield* Fiber.join(call);
      expect(failure.message).toContain('tool call "delegate_task" had no reply after 1h 5m');
      yield* Deferred.await(interrupted);
    }),
  );

  it("never claims a timed-out or stopped tool call did not run", () => {
    const timedOut = unansweredCallMessage(toolCall, ACP_MCP_TOOL_CALL_TIMEOUT);
    expect(timedOut).toContain("may or may not have run");
    expect(timedOut).toContain("not retried");
    expect(timedOut).not.toContain("safe to retry");

    const stopped = stoppedCallMessage(toolCall);
    expect(stopped).toContain("Whether the tool ran is unknown");
    expect(stopped).toContain("not retried");

    expect(stoppedCallMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(
      "The MCP call was stopped.",
    );
    expect(
      unansweredCallMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} },
        ACP_MCP_TOOL_CALL_TIMEOUT,
      ),
    ).toContain("may or may not have run");
  });
});
