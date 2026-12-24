import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { dispatcherClarifications, dispatcherContinuation } from "./requestRecovery";

const ClarificationReply = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  questionId: Schema.String,
  originalMessageId: MessageId,
  routingRequestId: Schema.String,
  text: Schema.String,
  commandId: CommandId,
  state: Schema.Literals(["queued", "issued", "accepted", "unavailable"]),
});

export type ClarificationReply = typeof ClarificationReply.Type;
const isReply = Schema.is(ClarificationReply);

export function readClarificationReplies(
  value: unknown,
): readonly ClarificationReply[] | undefined {
  return Array.isArray(value) ? value.filter(isReply) : undefined;
}

export function clarificationReplyKey(
  reply: Pick<ClarificationReply, "environmentId" | "threadId" | "requestId">,
) {
  return JSON.stringify([reply.environmentId, reply.threadId, reply.requestId]);
}

export function clarificationReplyInput(reply: ClarificationReply) {
  return {
    commandId: reply.commandId,
    threadId: reply.threadId,
    requestId: reply.requestId,
    answers: {
      [reply.questionId]: dispatcherContinuation(
        {
          messageId: reply.originalMessageId,
          requestId: reply.requestId,
          routingRequestId: reply.routingRequestId,
        },
        reply.text,
      ),
    },
  };
}

export type ClarificationRead =
  | { readonly state: "waiting" | "deleted" }
  | { readonly state: "live"; readonly projection: OrchestrationV2ThreadProjection };

export function clarificationReplyAction(reply: ClarificationReply, read: ClarificationRead) {
  if (read.state === "waiting") return "wait";
  if (read.state !== "live" || read.projection.thread.id !== reply.threadId) return "unavailable";
  const request = read.projection.runtimeRequests.find(({ id }) => id === reply.requestId);
  if (request?.status !== "pending") {
    // The server looks up the original command receipt before checking whether
    // the request is still pending. A reply could be what closed the request.
    return reply.state === "issued" ? "send" : "unavailable";
  }
  const current = dispatcherClarifications(read.projection).find(
    ({ requestId }) => requestId === reply.requestId,
  );
  return current?.messageId === reply.originalMessageId &&
    current.routingRequestId === reply.routingRequestId &&
    current.questionId === reply.questionId
    ? "send"
    : "unavailable";
}

export async function drainClarificationReply(
  reply: ClarificationReply,
  dependencies: {
    readonly read: () => ClarificationRead;
    readonly save: (
      from: ClarificationReply,
      state: ClarificationReply["state"],
    ) => Promise<ClarificationReply | undefined>;
    readonly dispatch: (reply: ClarificationReply) => Promise<"accepted" | "rejected" | "unknown">;
  },
): Promise<"done" | "wait" | "retry"> {
  const action = clarificationReplyAction(reply, dependencies.read());
  if (action === "wait") return "wait";
  if (action === "unavailable") {
    await dependencies.save(reply, "unavailable");
    return "done";
  }
  const issued = reply.state === "issued" ? reply : await dependencies.save(reply, "issued");
  if (!issued) return "done";
  // Local storage can yield while the connection or pending request changes.
  const rechecked = clarificationReplyAction(reply, dependencies.read());
  if (rechecked === "wait") return "wait";
  if (rechecked === "unavailable") {
    await dependencies.save(issued, "unavailable");
    return "done";
  }
  switch (await dependencies.dispatch(issued)) {
    case "accepted":
      await dependencies.save(issued, "accepted");
      return "done";
    case "rejected":
      await dependencies.save(issued, "unavailable");
      return "done";
    case "unknown":
      return "retry";
  }
}
