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

/**
 * Sends a thread's message while the saved drafts keep it, until `answered` is called. `earlier` is
 * the draft's own unanswered send: the same message leaves under the same ID, so it arrives once.
 */
export async function sendKeptMessage<Result extends AtomCommandResult<unknown, unknown> | null>(
  message: Omit<Parameters<typeof sideChatTurnKey>[0], "draftAttachments"> & {
    readonly draftKey: string;
    readonly draftAttachments: NonNullable<Parameters<typeof keepUnsentMessage>[3]>;
  },
  earlier: UnansweredSend | undefined,
  send: (sendId: string) => Promise<Result>,
) {
  const content = sideChatTurnKey(message);
  const unanswered = earlier?.content === content ? earlier : { id: randomUUID(), content };
  const { draftKey, text, context, draftAttachments } = message;
  const records = context?.records ?? [];
  const answered = keepUnsentMessage(draftKey, text, records, draftAttachments, unanswered);
  // Saved before it leaves, so a restart finds the message with its ID.
  await flushComposerDrafts();
  const result = await send(unanswered.id);
  return { result, answered, unanswered: wasRefused(result) ? undefined : unanswered };
}
