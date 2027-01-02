import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

/** Nothing here may come from the page, or claim that the sign-in worked. */
const NOTICES = {
  ended: {
    text: "The private sign-in you asked for ended. That does not mean it worked: take a fresh preview_snapshot to check.",
    summary: "Private sign-in ended",
  },
  closed: {
    text: "The private sign-in you asked for ended because its browser tab closed. That does not mean it worked: open the page again and take a fresh preview_snapshot to check.",
    summary: "Private sign-in tab closed",
  },
} as const;

/**
 * Tells the thread whose agent asked for a private sign-in that it is over, with the same queued
 * server notification as a launch notice. So it waits for a running turn, reopens a settled
 * thread, stays held after a Stop, and skips an archived or deleted thread.
 */
export class PrivateSignInWake extends Context.Service<
  PrivateSignInWake,
  {
    /** Returns at once. A failure is logged, so it never reaches the person ending the sign-in. */
    readonly send: (threadId: ThreadId, how: keyof typeof NOTICES) => Effect.Effect<void>;
  }
>()("t3/jones/previewPrivacy/PrivateSignInWake") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const sends = yield* Scope.Scope;

  const deliver = Effect.fn("PrivateSignInWake.deliver")(function* (
    threadId: ThreadId,
    how: keyof typeof NOTICES,
    id: string,
  ) {
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
    const { text, summary } = NOTICES[how];
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:private-sign-in:${id}`),
      threadId,
      messageId: MessageId.make(`message:private-sign-in:${id}`),
      text,
      notification: { source: { kind: "system" }, outcome: "updated", summary },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  return PrivateSignInWake.of({
    send: Effect.fn("PrivateSignInWake.send")(function* (threadId, how) {
      // One ID for every attempt, so a retry after a lost reply is a replay.
      const id = yield* random.uuidV4().pipe(Effect.orDie);
      yield* deliver(threadId, how, id).pipe(
        Effect.retry({
          times: 5,
          schedule: Schedule.exponential("1 second"),
          while: (error) =>
            error._tag === "OrchestratorProjectionError" ||
            error._tag === "OrchestratorDispatchError",
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("A private sign-in wake was dropped", { threadId, cause }),
        ),
        Effect.forkIn(sends),
      );
    }),
  });
});

export const layer = Layer.effect(PrivateSignInWake, make);
