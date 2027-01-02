import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  clearDraftAttachments,
  draftAttachmentKeysAtom,
  markDraftThreadChecked,
} from "../../state/composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftsAtom,
  draftThreadKey,
  isEmptyComposerDraft,
} from "../../state/composerDrafts.ts";
import { environmentShell } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { startThreadOutbox } from "../../state/threadOutbox.ts";
import { environmentThreadShells, undeliveredThreadKeysAtom } from "../../state/threads.ts";
import { uncheckedDraftKeysAtom } from "./draftFiles.ts";

const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (shell) => shell.removedAt),
);

/**
 * What each draft's own server answers about its thread. It is asked about files read from disk at
 * launch, and about a thread that left the list, which may only be archived.
 */
const draftThreadsAtom = Atom.make((get) => {
  const drafts = get(composerDraftsAtom);
  const unchecked = get(uncheckedDraftKeysAtom);
  const written = Object.keys(drafts).filter((key) => !isEmptyComposerDraft(drafts[key]));
  return [...new Set([...written, ...get(draftAttachmentKeysAtom)])].flatMap((key) => {
    const threadKey = draftThreadKey(key);
    const ref = parseScopedThreadKey(threadKey);
    // A chat that has not been sent, or has not left yet, has no thread to find.
    if (!ref || drafts[key]?.newChat || get(undeliveredThreadKeysAtom).has(threadKey)) return [];
    const leftList =
      get(removedAtAtom(ref.environmentId)).has(ref.threadId) &&
      get(environmentThreadShells.threadShellAtom(ref)) === null;
    if (!unchecked.has(key) && !leftList) return [];
    const { environmentId, threadId } = ref;
    const found = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId,
        input: { threadIds: [threadId] },
      }),
    );
    if (!AsyncResult.isSuccess(found) || found.waiting) return [];
    return [{ key, environmentId, deleted: found.value[threadId] === undefined }];
  });
}).pipe(Atom.withLabel("nitro:draft-threads"));

let watching = false;
let stopWatching: (() => void) | null = null;

/** Drops the draft of a deleted thread and its files, which no composer could show again. */
export async function dropDeletedThreadDrafts(): Promise<void> {
  if (watching || !(await startThreadOutbox()) || watching) return;
  watching = true;
  stopWatching = appAtomRegistry.subscribe(
    draftThreadsAtom,
    (threads) =>
      // One change, so this does not run again for a draft that is only half gone.
      Atom.batch(() => {
        for (const { key, environmentId, deleted } of threads) {
          if (deleted) {
            clearDraftAttachments(key, environmentId);
            clearComposerDraft(key);
          }
          markDraftThreadChecked(key);
        }
      }),
    { immediate: true },
  );
}

/** Resets the deleted-thread draft watcher to simulate a fresh app launch in tests. */
export function resetDeletedThreadDraftsForTest(): void {
  stopWatching?.();
  stopWatching = null;
  watching = false;
}
