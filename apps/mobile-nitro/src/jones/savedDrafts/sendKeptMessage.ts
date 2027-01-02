import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sideChatTurnKey } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import { randomUUID } from "../../platform/native.ts";
import {
  flushComposerDrafts,
  keepUnsentMessage,
  type UnansweredSend,
} from "../../state/composerDrafts.ts";

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

/** The server answered with a refusal, which it would repeat for the same ID. */
const wasRefused = (result: AtomCommandResult<unknown, unknown> | null) =>
  result?._tag === "Failure" &&
  !isAtomCommandOutcomeUnknown(result) &&
  isDispatchError(squashAtomCommandFailure(result));

/** Why a message stayed in the composer: nothing is sent that a restart could not find again. */
export const MESSAGE_NOT_SAVED =
  "Message not sent because this phone couldn't save it. Free up some storage, then try again.";

/**
 * Sends a thread's message while the saved drafts keep it, until `answered` is called. `earlier` is
 * the draft's own unanswered send: the same message leaves under the same ID, so it arrives once.
 * `onSaved` lets go of what the saved message now carries. Nothing is sent when it was not saved.
 */
export async function sendKeptMessage<Result extends AtomCommandResult<unknown, unknown> | null>(
  message: Omit<Parameters<typeof sideChatTurnKey>[0], "draftAttachments"> & {
    readonly draftKey: string;
    readonly draftAttachments: NonNullable<Parameters<typeof keepUnsentMessage>[3]>;
  },
  earlier: UnansweredSend | undefined,
  send: (sendId: string) => Promise<Result>,
  onSaved = () => {},
) {
  const content = sideChatTurnKey(message);
  const unanswered = earlier?.content === content ? earlier : { id: randomUUID(), content };
  const { draftKey, text, context, draftAttachments } = message;
  const records = context?.records ?? [];
  const answered = keepUnsentMessage(
    draftKey,
    text,
    records,
    draftAttachments,
    unanswered,
    context?.lastPictureNumber,
  );
  // Saved before it leaves, so a restart finds the message with its ID.
  if (!(await flushComposerDrafts())) return { saved: false as const, answered, unanswered };
  onSaved();
  const result = await send(unanswered.id);
  return {
    saved: true as const,
    result,
    answered,
    unanswered: wasRefused(result) ? undefined : unanswered,
  };
}
