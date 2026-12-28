import { watchComposerSendEdits } from "../../components/chat/preparingComposerImages";
import { composerDraftContentChanged } from "../../components/chat/composerSend.logic";
import type { ComposerEnterDraft } from "./composerEnterDraft";

const DOUBLE_ENTER_MS = 600;

export function watchComposerEnterEdits(draft: ComposerEnterDraft) {
  return watchComposerSendEdits(draft.target, (before, after) => {
    if (!before || !after) return composerDraftContentChanged(before, after);
    // A drag adds the chip immediately, then fills in the excerpt behind it.
    const sameThreads =
      before.threadContexts.length === after.threadContexts.length &&
      before.threadContexts.every((record, index) => {
        const next = after.threadContexts[index];
        return (
          next?.contextId === record.contextId &&
          next.environmentId === record.environmentId &&
          next.threadId === record.threadId &&
          next.label === record.label &&
          next.title === record.title
        );
      });
    return composerDraftContentChanged(before, {
      ...after,
      threadContexts: sameThreads ? before.threadContexts : after.threadContexts,
    });
  });
}

export function startComposerEnterPair(view: Window, editor: Element, draft: ComposerEnterDraft) {
  const pressedAt = view.performance.now();
  const watch = watchComposerEnterEdits(draft);
  const decision = Promise.withResolvers<boolean>();
  let closed = false;
  let cancelled = false;
  const finish = (sendItems: boolean) => {
    if (closed) return false;
    closed = true;
    view.clearTimeout(timer);
    const unchanged = watch() === "ready";
    cancelled = sendItems && unchanged;
    decision.resolve(!cancelled);
    return cancelled;
  };
  const timer = view.setTimeout(() => finish(false), DOUBLE_ENTER_MS);
  return {
    editor,
    keepCapture: decision.promise,
    get cancelled() {
      return cancelled;
    },
    close: () => finish(false),
    sendWith: (nextEditor: Element, nextDraft: ComposerEnterDraft) =>
      finish(
        editor === nextEditor &&
          draft.key === nextDraft.key &&
          draft.prompt === nextDraft.prompt &&
          view.performance.now() - pressedAt < DOUBLE_ENTER_MS,
      ),
  };
}
