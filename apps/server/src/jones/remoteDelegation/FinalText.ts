import { refusesBeforePosition } from "../../peer/PeerForwarding.ts";
import type { LinkedDelegatedSendResult } from "./SendProof.ts";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";

/**
 * The last reply `runId` gave on the task's thread there, which is its
 * result, read whole however long it is. A failed run prefers its error
 * from the activity view over an earlier reply, without taking another run's.
 * Led by a note when its provider reported running another model than it asked for.
 */
export const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
  readThread: (
    input: Omit<OrchestratorMcpThreadReadInput, "environmentId">,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
  threadId: ThreadId,
  runId: RunId,
  failed = false,
  probeSuccess = false,
  acceptedSend?: LinkedDelegatedSendResult,
) {
  if (acceptedSend?.replyItemId === null) return undefined;
  const newest =
    acceptedSend === undefined
      ? yield* readNewestFirst(readThread, threadId, runId, failed)
      : undefined;
  let reply = newest?.reply;
  let error: OrchestratorMcpThreadTimelineItem | undefined;
  // Position 0 contains the launch prompt; a cursorless linked read starts at the newest page.
  let afterPosition = 0;
  let run = newest?.run;
  let remainingItems = 0;
  let tailProbed = false;
  while (newest?.complete !== true) {
    const read = yield* readThread(
      acceptedSend === undefined
        ? {
            threadId,
            view: failed ? "activity" : "messages",
            limit: 100,
            runLimit: 50,
            maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
            afterPosition,
          }
        : {
            threadId,
            ...(acceptedSend.replyItemId === null ? {} : { itemId: acceptedSend.replyItemId }),
            maxCharsPerItem: 20_000,
          },
    );
    if (read.thread.threadId !== threadId) return yield* incomplete;
    if (acceptedSend !== undefined) {
      const item = read.items[0];
      if (
        read.items.length !== 1 ||
        item?.itemId !== acceptedSend.replyItemId ||
        item.runId !== runId ||
        item.sourceThreadId !== threadId ||
        (item.type !== "assistant_message" && (!failed || item.type !== "error"))
      )
        return yield* incomplete;
      reply = item;
      break;
    }
    run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
    reply =
      read.items.findLast((item) => item.type === "assistant_message" && item.runId === runId) ??
      reply;
    if (failed) {
      error = read.items.findLast((item) => item.type === "error" && item.runId === runId) ?? error;
    }
    if (!read.hasMore) break;
    if (read.nextPosition === null || read.nextPosition <= afterPosition) return yield* incomplete;
    if (!failed && probeSuccess && !tailProbed) {
      tailProbed = true;
      const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
      if (tailPosition > read.nextPosition) {
        const tail = yield* readThread({
          threadId,
          view: "messages",
          limit: 100,
          maxCharsPerItem: 20_000,
          afterPosition: tailPosition,
        });
        if (tail.thread.threadId !== threadId) return yield* incomplete;
        run ??= tail.recentRuns.find((candidate) => candidate.runId === runId);
        const tailReply = tail.items.findLast(
          (item) =>
            item.position > tailPosition &&
            item.type === "assistant_message" &&
            item.runId === runId,
        );
        if (!tail.hasMore && tailReply !== undefined) {
          reply = tailReply;
          break;
        }
      }
    }
    afterPosition = read.nextPosition;
    remainingItems = read.thread.itemCount - afterPosition - 1;
  }
  reply = error ?? reply;
  if (reply === undefined) return undefined;
  let text = reply.text ?? "";
  let part = reply;
  let previousOffset = 0;
  while (part.textTruncated) {
    const textOffset = part.nextTextOffset;
    // The MCP text offsets count UTF-16 code units, as String.length does.
    if (
      textOffset === undefined ||
      textOffset === null ||
      textOffset <= previousOffset ||
      textOffset !== text.length
    )
      return yield* incomplete;
    const rest = yield* readThread({
      threadId,
      itemId: reply.itemId,
      textOffset,
      maxCharsPerItem: 20_000,
    });
    const next = rest.items[0];
    if (
      rest.thread.threadId !== threadId ||
      rest.items.length !== 1 ||
      next === undefined ||
      next.itemId !== reply.itemId ||
      next.runId !== runId ||
      next.type !== reply.type ||
      next.sourceThreadId !== reply.sourceThreadId ||
      next.text === null ||
      next.text.length === 0
    )
      return yield* incomplete;
    text += next.text;
    previousOffset = textOffset;
    part = next;
  }
  if (acceptedSend !== undefined)
    return withExecutedModelNote(text, acceptedSend.model, acceptedSend.executedModel);
  return run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel);
});

const incomplete = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment returned incomplete task text; reconciliation remains pending.",
});

/**
 * Pages back until `runId`'s final item is certain. A failed run's error outranks a reply wherever
 * it sits, so without one the whole thread is read. Pages share one item to prove nothing moved
 * between them; if positions shift, restart once from the newest page before falling back forward.
 */
const readNewestFirst = Effect.fnUntraced(function* (
  readThread: (
    input: Omit<OrchestratorMcpThreadReadInput, "environmentId">,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
  threadId: ThreadId,
  runId: RunId,
  failed: boolean,
) {
  let run: OrchestratorMcpThreadRun | undefined;
  let reply: OrchestratorMcpThreadTimelineItem | undefined;
  let oldest: OrchestratorMcpThreadTimelineItem | undefined;
  let beforePosition = Number.MAX_SAFE_INTEGER;
  let restarts = 0;
  const forward = () => ({ complete: false, run, reply: undefined });
  while (true) {
    const read: OrchestratorMcpThreadReadResult | undefined = yield* readThread({
      threadId,
      view: failed ? "activity" : "messages",
      limit: 100,
      // Older pages only locate the item; its text is then read on its own.
      ...(oldest === undefined
        ? { runLimit: 50, maxCharsPerItem: 20_000 }
        : { maxCharsPerItem: 1 }),
      beforePosition,
    }).pipe(Effect.catchIf(refusesBeforePosition, () => Effect.undefined));
    if (read === undefined) return forward();
    if (read.thread.threadId !== threadId) return yield* incomplete;
    run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
    if (beforePosition === Number.MAX_SAFE_INTEGER) {
      // Nothing is newer than the newest page, so this peer ignored the cursor.
      if (read.hasMore) return forward();
    } else if (oldest !== undefined) {
      const meeting = read.items.at(-1);
      if (
        meeting?.itemId !== oldest.itemId ||
        meeting.sourceThreadId !== oldest.sourceThreadId ||
        meeting.position !== oldest.position
      ) {
        if (restarts >= 1) return forward();
        restarts += 1;
        reply = undefined;
        oldest = undefined;
        beforePosition = Number.MAX_SAFE_INTEGER;
        continue;
      }
    }
    const last = (type: OrchestratorMcpThreadTimelineItem["type"]) =>
      read.items.findLast((item) => item.type === type && item.runId === runId);
    const error = failed ? last("error") : undefined;
    reply ??= last("assistant_message");
    if (error !== undefined || (!failed && reply !== undefined))
      return { complete: true, run, reply: error ?? reply };
    if (read.earlierPosition === undefined || read.earlierPosition === null)
      return { complete: true, run, reply };
    const first: OrchestratorMcpThreadTimelineItem | undefined = read.items[0];
    if (first === undefined || first.position !== read.earlierPosition) return forward();
    // An item too large to share a page with the next one is stepped over instead.
    if (first.position + 1 < beforePosition) {
      beforePosition = first.position + 1;
      oldest = first;
    } else if (first.position < beforePosition) {
      beforePosition = first.position;
      oldest = undefined;
    } else {
      return forward();
    }
  }
});
