import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";
import { noteComposerSentByHand } from "../../jones/superwhisper/lateTranscriptReview";
import { cloneComposerImageForRetry } from "../ChatView.logic";
import { collapseExpandedComposerCursor } from "../../composer-logic";

type Ref<T> = { current: T };
type SendSnapshot = Pick<
  ComposerThreadDraftState,
  | "prompt"
  | "images"
  | "files"
  | "terminalContexts"
  | "previewAnnotations"
  | "reviewComments"
  | "threadContexts"
  | "environmentContexts"
> & {
  workstreamContexts?: ComposerThreadDraftState["workstreamContexts"];
  lastPictureNumber?: number | undefined;
};
type SendOwner = {
  routeThreadKey: string;
  currentRouteThreadKeyRef: Ref<string | null>;
  composerDraftTarget: ComposerThreadTarget;
  promptRef: Ref<string>;
  expectedDraft: ComposerThreadDraftState | null;
  isCurrentSend: () => boolean;
  /**
   * False while the composer shows another draft of this thread, such as a question's answer or a
   * queued message opened for an edit. Then only the store takes the prompt.
   */
  ownsEditor?: () => boolean;
};
type RecoveryCursor = { cursor: number; prompt: string; detectTrigger: boolean };

function matchesDraftContent(
  current: ComposerThreadDraftState | null,
  expected: ComposerThreadDraftState | null,
): boolean {
  if (current === expected) return true;
  if (current === null || expected === null) return false;
  // Next-turn model/mode persistence may change the draft without editing its content.
  return (
    current.prompt === expected.prompt &&
    current.images === expected.images &&
    current.files === expected.files &&
    current.terminalContexts === expected.terminalContexts &&
    current.previewAnnotations === expected.previewAnnotations &&
    current.reviewComments === expected.reviewComments &&
    current.threadContexts === expected.threadContexts &&
    current.workstreamContexts === expected.workstreamContexts &&
    current.environmentContexts === expected.environmentContexts
  );
}

export function clearSubmittedComposer(
  input: SendOwner & {
    resetCursor: () => void;
    /** Keeps the persisted draft until the turn's attachments are prepared (upstream e575d0165d). */
    keepSavedUntil?: Promise<unknown>;
  },
): { draft: ComposerThreadDraftState | null } | null {
  const store = useComposerDraftStore.getState();
  if (
    !input.isCurrentSend() ||
    !matchesDraftContent(store.getComposerDraft(input.composerDraftTarget), input.expectedDraft)
  ) {
    return null;
  }
  const isDisplayed =
    input.currentRouteThreadKeyRef.current === input.routeThreadKey &&
    input.ownsEditor?.() !== false;
  if (isDisplayed) input.promptRef.current = "";
  noteComposerSentByHand(input.composerDraftTarget);
  store.clearComposerContent(
    input.composerDraftTarget,
    input.keepSavedUntil === undefined ? undefined : { keepSavedUntil: input.keepSavedUntil },
  );
  if (isDisplayed) input.resetCursor();
  return { draft: store.getComposerDraft(input.composerDraftTarget) };
}

export function restoreFailedComposerSend(
  input: SendOwner & {
    backgroundDraftOpened: boolean;
    composerImagesRef: Ref<SendSnapshot["images"]>;
    composerFilesRef: Ref<SendSnapshot["files"]>;
    composerTerminalContextsRef: Ref<SendSnapshot["terminalContexts"]>;
    composerEnvironmentContextsRef?: Ref<SendSnapshot["environmentContexts"]>;
    snapshot: SendSnapshot;
    onRestore?: () => void;
    resetCursor: (options: RecoveryCursor) => void;
  },
): boolean {
  const isDisplayed =
    !input.backgroundDraftOpened &&
    input.currentRouteThreadKeyRef.current === input.routeThreadKey &&
    input.ownsEditor?.() !== false;
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.composerDraftTarget);
  if (!input.isCurrentSend() || !matchesDraftContent(draft, input.expectedDraft)) return false;
  const canRestore = isDisplayed
    ? input.promptRef.current.length === 0 &&
      input.composerImagesRef.current.length === 0 &&
      input.composerFilesRef.current.length === 0 &&
      input.composerTerminalContextsRef.current.length === 0 &&
      (input.composerEnvironmentContextsRef?.current.length ?? 0) === 0 &&
      (draft?.previewAnnotations.length ?? 0) === 0 &&
      (draft?.reviewComments.length ?? 0) === 0 &&
      (draft?.threadContexts.length ?? 0) === 0 &&
      (draft?.workstreamContexts.length ?? 0) === 0 &&
      (draft?.environmentContexts.length ?? 0) === 0
    : !composerDraftHasUserContent(draft);
  if (!canRestore) return false;

  input.onRestore?.();
  const snapshot = input.snapshot;
  const images = snapshot.images.map(cloneComposerImageForRetry);
  if (isDisplayed) {
    input.promptRef.current = snapshot.prompt;
    input.composerImagesRef.current = images;
    input.composerFilesRef.current = snapshot.files;
    input.composerTerminalContextsRef.current = snapshot.terminalContexts;
    if (input.composerEnvironmentContextsRef)
      input.composerEnvironmentContextsRef.current = snapshot.environmentContexts;
  }
  store.setPrompt(input.composerDraftTarget, snapshot.prompt);
  store.addImages(input.composerDraftTarget, images);
  store.raiseLastPictureNumber(input.composerDraftTarget, snapshot.lastPictureNumber);
  store.addFiles(input.composerDraftTarget, snapshot.files);
  store.setTerminalContexts(input.composerDraftTarget, snapshot.terminalContexts);
  store.setPreviewAnnotations(input.composerDraftTarget, snapshot.previewAnnotations);
  store.setReviewComments(input.composerDraftTarget, snapshot.reviewComments);
  store.setThreadContexts(input.composerDraftTarget, snapshot.threadContexts);
  store.setWorkstreamContexts(input.composerDraftTarget, snapshot.workstreamContexts ?? []);
  store.setEnvironmentContexts(input.composerDraftTarget, snapshot.environmentContexts);
  if (isDisplayed) {
    input.resetCursor({
      cursor: collapseExpandedComposerCursor(snapshot.prompt, snapshot.prompt.length),
      prompt: snapshot.prompt,
      detectTrigger: true,
    });
  }
  return true;
}
