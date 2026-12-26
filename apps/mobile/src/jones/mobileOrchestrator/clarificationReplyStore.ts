import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { appAtomRegistry } from "../../state/atom-registry";
import { saveMobilePreferences } from "../../state/preferences";
import { mergeComposerDraftContent } from "../../state/use-composer-drafts";
import { clarificationReplyKey, type ClarificationReply } from "./clarificationReply";
import { orchestratorDraftKey } from "./draft";

async function updateReplies(
  transform: (replies: readonly ClarificationReply[]) => readonly ClarificationReply[],
) {
  const result = await runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    optimistic: false,
    transform: (preferences) => ({
      mobileOrchestratorReplies: transform(preferences.mobileOrchestratorReplies ?? []),
    }),
  });
  if (result._tag !== "Success") throw new Error("Could not save the clarification reply.");
}

export async function saveClarificationReply(reply: ClarificationReply) {
  const key = clarificationReplyKey(reply);
  await updateReplies((rows) =>
    rows.some((row) => clarificationReplyKey(row) === key) ? rows : [...rows, reply],
  );
}

export async function advanceClarificationReply(
  from: ClarificationReply,
  state: ClarificationReply["state"],
) {
  let next: ClarificationReply | undefined;
  await updateReplies((rows) =>
    rows.map((row) => {
      if (
        row.commandId !== from.commandId ||
        clarificationReplyKey(row) !== clarificationReplyKey(from) ||
        row.state !== from.state
      )
        return row;
      next = { ...row, state };
      return next;
    }),
  );
  return next;
}

/** An unavailable reply was never sent and this row is its only copy, so its text goes to the draft. */
export async function dismissClarificationReply(reply: ClarificationReply) {
  if (reply.state === "unavailable") {
    await mergeComposerDraftContent(orchestratorDraftKey(reply), {
      text: reply.text,
      attachments: [],
    });
  }
  await updateReplies((rows) =>
    rows.filter(
      (row) =>
        row.commandId !== reply.commandId ||
        clarificationReplyKey(row) !== clarificationReplyKey(reply) ||
        (row.state !== "accepted" && row.state !== "unavailable"),
    ),
  );
}
