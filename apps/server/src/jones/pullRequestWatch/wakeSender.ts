import type { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type { DelayNotice } from "./rateLimitNotice.ts";

/**
 * Sends watch wakes so that each reaches its thread once. A command can be stored and still give no
 * clear answer, for example when the pass that sent it runs out of time. The server stores one
 * command ID once and answers a repeat with the first result, so an unclear wake is sent again as it
 * was. Building it anew would give it a new ID and wake the thread twice.
 */
export function makeWakeSender<Command extends { readonly commandId: CommandId }, A, E>(
  dispatch: (command: Command) => Effect.Effect<A, E>,
) {
  /** Commands with delay notices that were cut off before an answer. */
  const unanswered = new Map<
    CommandId,
    { readonly command: Command; readonly notices: ReadonlyArray<DelayNotice> }
  >();

  /** Fails only if the command was not stored. `notices` are the delay notices it carries. */
  const send = (command: Command, notices: ReadonlyArray<DelayNotice> = []): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (notices.length > 0) unanswered.set(command.commandId, { command, notices });
      for (const notice of notices) notice.sent();
      return dispatch(command).pipe(
        // The repeat tells a refused command from one stored before its answer got lost.
        Effect.catchCause(() => dispatch(command)),
        Effect.tap(() => Effect.sync(() => unanswered.delete(command.commandId))),
        Effect.tapCause(() =>
          Effect.sync(() => {
            unanswered.delete(command.commandId);
            for (const notice of notices) notice.refused();
          }),
        ),
      );
    });

  return {
    send,
    /**
     * Sends the cut off commands again. Do this last in a pass, since one that hangs would hold up
     * the reads. Once the pause is over, a notice that was never stored is not worth storing.
     */
    resend: Effect.suspend(() =>
      Effect.forEach(
        [...unanswered.values()],
        ({ command, notices }) =>
          notices.some((notice) => notice.current())
            ? send(command, notices).pipe(Effect.ignoreCause)
            : Effect.sync(() => void unanswered.delete(command.commandId)),
        { discard: true },
      ),
    ),
  };
}
