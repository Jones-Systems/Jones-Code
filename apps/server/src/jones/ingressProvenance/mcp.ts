import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isVoiceIngressChannel } from "@t3tools/contracts/jones/ingressProvenance";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { IngressProvenanceService, type ResolvedRunLineage } from "./IngressProvenanceService.ts";

/** Tools that start, steer or schedule other work. A tainted run's lineage follows them. */
export const LINEAGE_PROPAGATING_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_send",
  "t3_thread_launch",
  "delegate_task",
  "schedule_task",
]);

/**
 * Whether `wrap` can change this tool at all. Callers skip `wrap` for every other tool so those
 * tools register with no extra effect steps, which keeps toolkit registration order stable.
 */
export const wrapsTool = (tool: Tool.Any): boolean =>
  LINEAGE_PROPAGATING_TOOLS.has(tool.name) || tool.name === "t3_pending_request";

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Ingress provenance is unavailable, so this call was not made. Try again.",
  });

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/** The thread and run a successful call reached; the run may be named, or is read from the thread. */
const reachedWork = (toolName: string, result: unknown) => {
  const record = asRecord(result);
  switch (toolName) {
    case "t3_thread_send":
      return { threadId: stringField(record, "threadId"), runId: stringField(record, "runId") };
    case "delegate_task":
      return {
        threadId: stringField(record, "childThreadId"),
        runId: stringField(record, "childRunId"),
      };
    case "t3_thread_launch":
      return {
        threadId: stringField(record, "threadId"),
        runId: stringField(record, "runId"),
      };
    default:
      return { threadId: undefined, runId: undefined };
  }
};

const refusesTaintedAnswer = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "A voice-originated run cannot answer or approve a request, and a run cannot answer one a voice-originated run raised. Ask M Jones to answer it in the app.",
});

const isVoiceLineage = (lineage: ResolvedRunLineage | undefined) =>
  lineage !== undefined && isVoiceIngressChannel(lineage.channel);

/**
 * Wraps one MCP tool handler. For a propagating tool it hands the caller run's tainted lineage to
 * the work the call started, per run: a thread's later typed message starts clean. For
 * `t3_pending_request` it refuses an answer when voice is on either side of it.
 */
export const wrap = Effect.fn("IngressProvenanceMcp.wrap")(function* <E>(
  tool: Tool.Any,
  handler: (params: object) => Effect.Effect<unknown, E>,
) {
  const service = yield* Effect.serviceOption(IngressProvenanceService);
  if (Option.isNone(service)) return handler;
  const provenance = service.value;
  const propagates = LINEAGE_PROPAGATING_TOOLS.has(tool.name);
  const answersRequests = tool.name === "t3_pending_request";
  if (!propagates && !answersRequests) return handler;

  const callerRun = Effect.fn("IngressProvenanceMcp.callerRun")(function* (
    scope: McpInvocationContext.McpInvocationScope,
  ) {
    if (scope.thread === undefined) return undefined;
    return yield* provenance.currentRun(scope.thread.threadId).pipe(Effect.mapError(unavailable));
  });

  return (params: object) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* callerRun(scope);

      if (answersRequests) {
        const input = asRecord(params);
        if (input.action === "respond") {
          const targetThreadId = (stringField(input, "threadId") ?? scope.thread?.threadId) as
            | ThreadId
            | undefined;
          const requestId = stringField(input, "requestId");
          const target =
            targetThreadId === undefined || requestId === undefined
              ? undefined
              : yield* provenance
                  .lineageForRequest(targetThreadId, requestId as never)
                  .pipe(Effect.mapError(unavailable));
          if (isVoiceLineage(caller?.lineage) || isVoiceLineage(target))
            return yield* refusesTaintedAnswer;
        }
        return yield* handler(params);
      }

      const result = yield* handler(params);
      const from = caller?.lineage;
      if (from === undefined || caller === undefined) return result;
      // The call already took effect; a lineage that cannot be written must surface, not vanish.
      if (tool.name === "schedule_task") {
        const scheduledTaskId = stringField(asRecord(result), "scheduledTaskId");
        if (scheduledTaskId !== undefined)
          yield* provenance
            .seedScheduledTask({ scheduledTaskId, from, viaTool: tool.name })
            .pipe(Effect.mapError(unavailable));
        return result;
      }
      const reached = reachedWork(tool.name, result);
      if (reached.threadId === undefined) return result;
      const toThreadId = reached.threadId as ThreadId;
      const toRunId =
        (reached.runId as RunId | undefined) ??
        (yield* provenance.currentRun(toThreadId).pipe(Effect.mapError(unavailable)))?.runId;
      if (toRunId === undefined) return result;
      yield* provenance
        .propagate({ fromRunId: caller.runId, from, toThreadId, toRunId, viaTool: tool.name })
        .pipe(Effect.mapError(unavailable));
      return result;
    }) as Effect.Effect<
      unknown,
      E | OrchestratorMcpFailure,
      McpInvocationContext.McpInvocationContext
    >;
});
