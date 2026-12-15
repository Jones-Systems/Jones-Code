// Jones-owned deadlines and reply delivery for the MCP calls the ACP bridges forward: the stdio
// bridge, the `acp-mcp-call` terminal fallback and MCP-over-ACP. Each bridge keeps its HTTP
// transport, session and ordering; it calls these where it sends a message and reads the reply.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/**
 * Applies to every message that is not a tool call: `initialize`, notifications, `tools/list`,
 * `ping` and the client's replies to server requests. None of them waits on a person or a
 * task, so a server that has not answered by now is wedged.
 */
export const ACP_MCP_PROTOCOL_CALL_TIMEOUT: Duration.Duration = Duration.seconds(60);

/**
 * The bridge cannot tell which `tools/call` is slow, so this outlasts the longest server-side
 * wait: `request_secret` waits up to an hour for its owner and a preview `open` eleven minutes,
 * while `delegate_task` and `t3_thread_wait` stay under 45 seconds. A margin covers transport.
 */
export const ACP_MCP_TOOL_CALL_TIMEOUT: Duration.Duration = Duration.minutes(65);

export interface AcpMcpCallDeadlines {
  readonly protocol: Duration.Input;
  readonly toolCall: Duration.Input;
}

const DEFAULT_ACP_MCP_CALL_DEADLINES: AcpMcpCallDeadlines = {
  protocol: ACP_MCP_PROTOCOL_CALL_TIMEOUT,
  toolCall: ACP_MCP_TOOL_CALL_TIMEOUT,
};

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;

/** The `tools/call` tool name, or undefined for any other message. */
const toolCallName = (message: unknown): string | undefined => {
  const record = asRecord(message);
  if (record?.method !== "tools/call") return undefined;
  const name = asRecord(record.params)?.name;
  return typeof name === "string" && name.length > 0 ? name : "";
};

const isToolCall = (message: unknown): boolean => toolCallName(message) !== undefined;

/** The id a JSON-RPC request waits on. Notifications and replies to the server expect none. */
export const expectedReplyId = (message: unknown): unknown => {
  const record = asRecord(message);
  return typeof record?.method === "string" && record.id !== undefined && record.id !== null
    ? record.id
    : undefined;
};

/**
 * Whether a payload answers the client's request `requestId`. A server request that happens to
 * reuse the id carries a `method`; it is not the reply.
 */
export const isReplyTo = (payload: unknown, requestId: unknown): boolean =>
  (Array.isArray(payload) ? payload : [payload]).some((entry) => {
    const record = asRecord(entry);
    return record !== null && record.id === requestId && typeof record.method !== "string";
  });

/**
 * Ends a response's payloads at the reply to `message`, so the reply is delivered while the
 * server still holds the SSE stream open. Ending the stream closes its response body. Messages
 * that expect no reply keep reading to the end of the response.
 */
export const untilReply = <E, R>(
  payloads: Stream.Stream<unknown, E, R>,
  message: unknown,
): Stream.Stream<unknown, E, R> => {
  const requestId = expectedReplyId(message);
  return requestId === undefined
    ? payloads
    : payloads.pipe(Stream.takeUntil((payload) => isReplyTo(payload, requestId)));
};

/** How long the bridge lets `message` wait for its reply. */
export const callDeadline = (
  message: unknown,
  deadlines: Partial<AcpMcpCallDeadlines> = {},
): Duration.Input =>
  isToolCall(message)
    ? (deadlines.toolCall ?? DEFAULT_ACP_MCP_CALL_DEADLINES.toolCall)
    : (deadlines.protocol ?? DEFAULT_ACP_MCP_CALL_DEADLINES.protocol);

const describeDuration = (deadline: Duration.Input): string =>
  Duration.format(Duration.fromInputUnsafe(deadline));

/**
 * What a caller is told when no reply came in time. A tool call was sent, so whether it ran is
 * unknown and the bridge never resends it; every other message runs no tool.
 */
export const unansweredCallMessage = (message: unknown, deadline: Duration.Input): string => {
  const waited = describeDuration(deadline);
  const name = toolCallName(message);
  if (name !== undefined) {
    return (
      `T3 Code MCP tool call${name === "" ? "" : ` "${name}"`} had no reply after ${waited}. ` +
      "The request was sent, so the tool may or may not have run; it was not retried. " +
      "Check what it changed before calling it again."
    );
  }
  const method = asRecord(message)?.method;
  return (
    `T3 Code MCP ${typeof method === "string" ? method : "reply"} had no reply after ${waited}. ` +
    "No tool ran for it; it is safe to retry."
  );
};

/** What a caller is told when Stop ended the wait for `message`'s reply. */
export const stoppedCallMessage = (message: unknown): string =>
  isToolCall(message)
    ? "The MCP tool call was stopped before its reply arrived. " +
      "Whether the tool ran is unknown; it was not retried. Check what it changed before calling it again."
    : "The MCP call was stopped.";

/**
 * Bounds one HTTP exchange: sending `message` and reading until its reply. At the deadline the
 * exchange is interrupted, which aborts its fetch and closes its response body, and the call
 * fails with the error `onDeadline` builds from the caller-facing message. A stalled
 * `initialize` therefore releases the exchanges queued behind it.
 */
export const boundActiveMcpCall = <A, E, R, E2>(
  message: unknown,
  exchange: Effect.Effect<A, E, R>,
  options: {
    readonly onDeadline: (message: string) => E2;
    readonly deadlines?: Partial<AcpMcpCallDeadlines> | undefined;
  },
): Effect.Effect<A, E | E2, R> => {
  const deadline = callDeadline(message, options.deadlines);
  return exchange.pipe(
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () => Effect.fail(options.onDeadline(unansweredCallMessage(message, deadline))),
    }),
  );
};
