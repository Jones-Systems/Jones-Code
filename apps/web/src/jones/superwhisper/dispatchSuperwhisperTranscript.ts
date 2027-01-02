import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage, wasBootstrapThreadDeleted } from "@t3tools/client-runtime/errors";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { planThreadPullRequestMutation } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import type { AnyRouter } from "@tanstack/react-router";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperDeliveryPayload,
} from "@t3tools/contracts/jones/superwhisper";
import { msg } from "gt-react";
import {
  checkoutPullRequestUrlToLink,
  composerDraftHasUserContent,
  composerTargetKey,
  flushComposerDraftStorage,
  resolveComposerDraftKey,
  resolveLiveComposerDraftTarget,
  restoreFailedDraftThread,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import {
  draftFanoutSelectionsAtom,
  restoreComposerDraft,
} from "../../components/chat/chatViewSend";
import { composerDraftContentChanged } from "../../components/chat/composerSend.logic";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import {
  composerAttachmentCancelGeneration,
  holdComposerSend,
} from "../../components/chat/preparingComposerImages";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { m } from "../i18n/messages";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { newThreadId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { assignNewThreadWorkstream } from "../composer/newThreadWorkstream";
import { startedThreadProfileId } from "../sidebarProfiles/draftProfile";
import { assignNewThreadProfile } from "../sidebarProfiles/newThreadProfile";
import { pendingSends } from "../pendingSends/store";
import { hasSavedSend } from "../pendingSends/savedSends";
import type { usePendingTurn } from "../pendingSends/usePendingTurn";
import { acknowledgeAccountRouting } from "../accountRouting/composerAccountRouting";
import { acknowledgeComposerSelection } from "../threadConfiguration/composerSelection";
import type { RespondToUserInput } from "../questionAnswer/submitUserInputResponse";
import {
  captureWasSentByHand,
  readDeliveryRecord,
  recordDeliveryStep,
  type CaptureInsertedRange,
} from "./captureRecords";
import {
  clearComposerCursor,
  insertSuperwhisperTranscript,
  readComposerCursor,
  recordComposerCursor,
  superwhisperCursorKeyForComposerTarget,
} from "./composerCursor";
import {
  countRefusedLateTranscript,
  holdLateTranscript,
  removeLateTranscript,
  type LateTranscript,
} from "./lateTranscriptReview";
import { deliverQuestionTranscript, isQuestionDelivery } from "./deliverQuestionTranscript";
import { readRemovedThread } from "./finishQuestionFill";
import { persistSuperwhisperThreadModes, prepareSuperwhisperTurn } from "./prepareSuperwhisperTurn";
import { useSuperwhisperStore } from "./superwhisperStore";
import { superwhisperEnterDeliveryDecision } from "./armSuperwhisperTarget";
import {
  archivedThreadText,
  composerTargetForSuperwhisper,
  deletedThreadText,
  interruptedSendText,
} from "./superwhisperPresentation";
import { openSuperwhisperTarget, superwhisperTargetToast } from "./SuperwhisperToastLink";
import { watchHandSend } from "./watchHandSend";

const handledDeliveries = new Set<string>();
const acknowledgedDeliveries = new Set<string>();
const inFlightDeliveries = new Set<string>();
const sendingTargets = new Set<string>();
// Base UI Toast.Provider defaults to 5,000 ms; halve unattended auto-dismiss for sent toasts only.
const SUPERWHISPER_SENT_TOAST_TIMEOUT_MS = 2_500;

type SendTurn = ReturnType<typeof usePendingTurn>;
type DispatchOptions = {
  bridge: DesktopSuperwhisperBridge;
  router: AnyRouter;
  sendTurn: SendTurn;
  respondToUserInput: RespondToUserInput;
};

function resolveTarget(target: ComposerThreadTarget) {
  const live = resolveLiveComposerDraftTarget(target);
  return typeof live === "string"
    ? (useComposerDraftStore.getState().getDraftSession(live)?.promotedTo ?? live)
    : live;
}

async function linkCheckoutPullRequest(ref: ScopedThreadRef, url: string) {
  const reference = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (!reference) return;
  const mutation = planThreadPullRequestMutation({
    capabilities: appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId)
      ?.environment.capabilities,
    threadId: ref.threadId,
    reference: { ...reference, url },
    linked: true,
  });
  if (mutation?.type !== "thread.pull-request.link") return;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.linkPullRequest,
    {
      environmentId: ref.environmentId,
      input: mutation.input,
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    console.warn(
      "Failed to link the checked-out pull request to its thread.",
      squashAtomCommandFailure(result),
    );
  }
}

function restoreClearedComposer(
  target: ComposerThreadTarget,
  submitted: ComposerThreadDraftState,
  snapshot: Awaited<ReturnType<typeof prepareSuperwhisperTurn>>["snapshot"],
) {
  const state = useComposerDraftStore.getState();
  const current = state.getComposerDraft(target);
  if (composerDraftHasUserContent(current)) {
    restoreComposerDraft(target, {
      ...snapshot,
      draftText: submitted.prompt,
      terminalContexts: [...submitted.terminalContexts],
    });
    if (!current?.replyTo && submitted.replyTo) state.setReplyTo(target, submitted.replyTo);
    return;
  }
  replaceComposerContent(target, submitted);
}

function replaceComposerContent(
  target: ComposerThreadTarget,
  previous: ComposerThreadDraftState | null,
) {
  const state = useComposerDraftStore.getState();
  const current = state.getComposerDraft(target);
  const key = resolveComposerDraftKey(state, target);
  if (key === null) return;
  // Replace just the stored content so the current picker and pending items survive.
  const content = previous ?? draftWithPromptOnly(null, "");
  const next = current
    ? {
        ...current,
        prompt: content.prompt,
        images: content.images,
        lastPictureNumber: content.lastPictureNumber,
        files: content.files,
        nonPersistedImageIds: content.nonPersistedImageIds,
        persistedAttachments: content.persistedAttachments,
        terminalContexts: content.terminalContexts,
        previewAnnotations: content.previewAnnotations,
        reviewComments: content.reviewComments,
        threadContexts: content.threadContexts,
        workstreamContexts: content.workstreamContexts,
        environmentContexts: content.environmentContexts,
        replyTo: content.replyTo,
      }
    : content;
  const draftsByThreadKey = { ...state.draftsByThreadKey };
  if (
    previous === null &&
    next.activeProvider === null &&
    Object.keys(next.modelSelectionByProvider).length === 0 &&
    !next.modelSelectionExplicit &&
    next.accountRouting === undefined &&
    next.runtimeMode === null &&
    next.interactionMode === null
  ) {
    delete draftsByThreadKey[key];
  } else {
    draftsByThreadKey[key] = next;
  }
  useComposerDraftStore.setState({ draftsByThreadKey });
}

function undoComposerRestore(
  target: ComposerThreadTarget,
  before: ComposerThreadDraftState | null,
  restored: ComposerThreadDraftState | null,
): boolean {
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(target);
  if (
    !current ||
    !restored ||
    composerDraftContentChanged(restored, current) ||
    restored.files.some((file, index) => file.file !== current.files[index]?.file)
  ) {
    return false;
  }
  if (before === null) {
    replaceComposerContent(target, null);
    return true;
  }

  // Keep upload and image persistence progress that belongs to the next draft.
  const files = new Map(current.files.map((file) => [file.id, file]));
  const imageIds = new Set(before.images.map((image) => image.id));
  const persisted = new Map(before.persistedAttachments.map((image) => [image.id, image]));
  for (const image of current.persistedAttachments) {
    if (imageIds.has(image.id) || persisted.has(image.id)) persisted.set(image.id, image);
  }
  replaceComposerContent(target, {
    ...before,
    files: before.files.map((file) => files.get(file.id) ?? file),
    nonPersistedImageIds: current.nonPersistedImageIds.filter((id) => imageIds.has(id)),
    persistedAttachments: [...persisted.values()],
  });
  return true;
}

const draftChangedError = () =>
  new Error(m(msg("The draft changed while preparing this message. Review it and send again.")));

function notifyDiscardedDraft() {
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Superwhisper draft was discarded")),
      description: m(msg("No message was sent. The recording is still available in Superwhisper.")),
    }),
  );
}

async function waitForDraftWork(key: string, blocked: () => boolean): Promise<boolean> {
  const generation = composerAttachmentCancelGeneration(key);
  const controller = new AbortController();
  const unsubscribe = useSuperwhisperStore.subscribe(() => {
    if (blocked()) controller.abort();
  });
  try {
    await pendingDraftWork.wait(key, controller.signal);
    return composerAttachmentCancelGeneration(key) === generation;
  } finally {
    unsubscribe();
  }
}

function assertDraftUnchanged(
  draft: ComposerThreadDraftState,
  current: ComposerThreadDraftState | null,
) {
  if (
    !current ||
    composerDraftContentChanged(draft, current) ||
    draft.activeProvider !== current.activeProvider ||
    draft.modelSelectionByProvider !== current.modelSelectionByProvider ||
    draft.modelSelectionExplicit !== current.modelSelectionExplicit ||
    draft.accountRouting !== current.accountRouting ||
    draft.runtimeMode !== current.runtimeMode ||
    draft.interactionMode !== current.interactionMode
  ) {
    throw draftChangedError();
  }
  return current;
}

const appendTranscript = (draft: string, text: string) =>
  draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text;

/**
 * Where a delivery's text is. After a reload the desktop repeats a delivery whose text may be in the
 * draft already, may have been sent, edited or deleted there by its owner, or may be on its way.
 */
function locateTranscript(
  draft: string,
  delivery: SuperwhisperDeliveryPayload,
): {
  readonly kind: "new" | "draft" | "taken" | "sending";
  readonly insertedRange?: CaptureInsertedRange;
} {
  const { step, insertedRange } = readDeliveryRecord(delivery);
  if (step === "waiting") return { kind: "new" };
  // The previous send cleared its draft. Matching words or offsets can belong to the next draft.
  if (step === "sending") return { kind: "sending" };
  const expected = delivery.text.trim();
  if (
    insertedRange &&
    insertedRange.start >= 0 &&
    insertedRange.end <= draft.length &&
    draft.slice(insertedRange.start, insertedRange.end).trim() === expected
  ) {
    return { kind: "draft", insertedRange };
  }
  if (draft.trimEnd().endsWith(delivery.text.trimEnd())) return { kind: "draft" };
  return { kind: "taken" };
}

/** The draft was recorded for one computer and now starts its thread on another. */
function movedEnvironment(
  { target: recorded }: SuperwhisperDeliveryPayload,
  target: ComposerThreadTarget,
): boolean {
  if (recorded.kind !== "draft" || recorded.environmentId === undefined) return false;
  const environmentId =
    typeof target === "string"
      ? useComposerDraftStore.getState().getDraftSession(target)?.environmentId
      : target.environmentId;
  return environmentId !== undefined && environmentId !== recorded.environmentId;
}

/** Composer content for a transcript-only replay or an empty box after confirmation. */
function draftWithPromptOnly(
  draft: ComposerThreadDraftState | null,
  prompt: string,
): ComposerThreadDraftState {
  return {
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
    ...draft,
    prompt,
    images: [],
    files: [],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    workstreamContexts: [],
    environmentContexts: [],
    replyTo: null,
  };
}

const messageIdFor = (delivery: SuperwhisperDeliveryPayload, review?: LateTranscript) =>
  MessageId.make(
    `superwhisper:${delivery.deliveryId}${review?.refusedSends ? `:${review.refusedSends}` : ""}`,
  );

async function sendTranscript(
  delivery: SuperwhisperDeliveryPayload,
  { router, sendTurn }: Pick<DispatchOptions, "router" | "sendTurn">,
  /** The owner reviewed this recording and sends it as a message of its own. */
  review?: LateTranscript,
) {
  const originalTarget = composerTargetForSuperwhisper(delivery.target);
  const initialTarget = resolveTarget(originalTarget);
  if (initialTarget === null) {
    notifyDiscardedDraft();
    return;
  }
  let target = initialTarget;
  if (!delivery.text.trim()) {
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title: m(msg("Superwhisper returned an empty transcript")),
        router,
        target,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }
  const store = useComposerDraftStore.getState();
  // The desktop was told about a reviewed recording when it was put aside.
  const blocked = () => !review && useSuperwhisperStore.getState().isDeliveryBlocked(delivery);
  if (blocked()) return;
  if (
    useSuperwhisperStore
      .getState()
      .isDuplicateAutoSentFolder(delivery.folderId, delivery.deliveryId)
  ) {
    console.warn("Skipped duplicate Superwhisper recording delivery.", {
      folderId: delivery.folderId,
      deliveryId: delivery.deliveryId,
    });
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title: m(msg("Couldn't send Superwhisper recording")),
        description: m(
          msg("No message was sent. The recording is still available in Superwhisper."),
        ),
        router,
        target,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }
  // An imported image can have a chip before it has bytes. Let imports finish before
  // taking the draft snapshot. A replay of a previous send may have an unrelated draft.
  const draftKey = composerTargetKey(target);
  let draftWorkReady = true;
  if (
    !review &&
    readDeliveryRecord(delivery).step === "waiting" &&
    pendingDraftWork.has(draftKey)
  ) {
    draftWorkReady = await waitForDraftWork(draftKey, blocked);
    if (blocked()) return;
    const live = resolveTarget(originalTarget);
    if (live === null) {
      notifyDiscardedDraft();
      return;
    }
    target = live;
  }
  const removed = typeof target === "string" ? null : await readRemovedThread(target);
  if (blocked()) return;
  if (removed === "deleted") {
    const [title, description] = deletedThreadText();
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title,
        description,
        router,
        target: null,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }
  const { step } = readDeliveryRecord(delivery);
  const moved = movedEnvironment(delivery, target);
  if (
    !review &&
    step !== "drafted" &&
    (moved || (step === "waiting" && captureWasSentByHand(delivery.armId)))
  ) {
    if (typeof target === "string") store.retainDraftThread(target);
    // Until it is saved here, the desktop must keep the recording and deliver it again.
    if (!holdLateTranscript(delivery, target))
      throw new Error("The late Superwhisper recording could not be saved.");
    useSuperwhisperStore.getState().recordAutoSentFolder(delivery.folderId, delivery.deliveryId);
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title: m(msg("Late Superwhisper recording needs review")),
        description: moved
          ? m(msg("Its draft moved to another computer. Nothing was sent."))
          : m(msg("You sent the message before the recording arrived. Nothing else was sent.")),
        router,
        target,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }
  const stored = store.getComposerDraft(target);
  const written = stored?.prompt ?? "";
  const located = review ? { kind: "sending" as const } : locateTranscript(written, delivery);
  if (located.kind === "taken" || (located.kind === "sending" && removed === "archived")) {
    const [title, description] = interruptedSendText();
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title,
        description,
        router,
        target,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }
  if (typeof target === "string") store.retainDraftThread(target);
  // What the draft holds now is the next message, so the repeated send leaves it alone.
  const alone = located.kind === "sending";
  const inDraft = located.kind === "draft";
  const liveCursorKey = superwhisperCursorKeyForComposerTarget(target);
  const originalCursorKey = superwhisperCursorKeyForComposerTarget(originalTarget);
  const recordedCursor =
    alone || inDraft ? null : readComposerCursor(liveCursorKey, originalCursorKey);
  const insertion =
    alone || inDraft ? null : insertSuperwhisperTranscript(written, delivery.text, recordedCursor);
  const prompt = alone || inDraft ? written : insertion!.prompt;
  const insertedRange = inDraft ? located.insertedRange : insertion?.insertedRange;
  const existing = inDraft
    ? located.insertedRange
      ? `${written.slice(0, located.insertedRange.start)}${written.slice(located.insertedRange.end)}`
      : written.trimEnd().slice(0, -delivery.text.trimEnd().length).trimEnd()
    : written;
  if (!alone) {
    store.setPrompt(target, prompt);
    flushComposerDraftStorage();
    recordDeliveryStep(delivery, "drafted", insertedRange ? { insertedRange } : undefined);
    if (insertedRange) {
      recordComposerCursor(target, prompt, {
        start: insertedRange.end,
        end: insertedRange.end,
      });
    }
  }
  const transcriptDraft = alone
    ? draftWithPromptOnly(stored, delivery.text)
    : store.getComposerDraft(target);
  if (!transcriptDraft) return;
  if (removed === "archived") {
    toastManager.add(
      superwhisperTargetToast({
        type: "warning",
        title: m(msg("Superwhisper recording kept in draft")),
        description: archivedThreadText(),
        router,
        target: null,
        fallbackLabel: delivery.target.label,
      }),
    );
    return;
  }

  const messageId = messageIdFor(delivery, review);
  const watchedSession = typeof target === "string" ? store.getDraftSession(target) : null;
  const watchedRef =
    typeof target !== "string"
      ? target
      : watchedSession && scopeThreadRef(watchedSession.environmentId, watchedSession.threadId);
  // A transcript sent alone is not in the draft, so the owner's own send cannot take it.
  const handSend =
    alone || watchedRef === null ? null : watchHandSend(watchedRef, messageId, delivery.text);
  /** The owner's own send reports its outcome, so this delivery has nothing left to send or say. */
  const leftToHandSend = () => {
    if (!handSend || !watchedRef) return false;
    const live = resolveTarget(originalTarget);
    const draftNow = live === null ? "" : (store.getComposerDraft(live)?.prompt ?? "");
    if (!handSend.tookTranscript(draftNow)) return false;
    // A later retranscription of this recording must not send it again.
    useSuperwhisperStore.getState().recordAutoSentFolder(delivery.folderId, delivery.deliveryId);
    const own = pendingSends.get(watchedRef.environmentId, watchedRef.threadId, messageId);
    if (own) pendingSends.dismiss(own.key);
    return true;
  };

  let recoveryTarget: ComposerThreadTarget = target;
  let draft = transcriptDraft;
  let recover: ((error: unknown) => void) | undefined;
  let submitted: ComposerThreadDraftState | undefined;
  let accepted = false;
  /** Its own row in the chat still has the whole message and the ways to recover it. */
  let keptPending = false;
  /** Takes the transcript back out of the draft, if a failed send turns out to have arrived. */
  let removeKept: (() => void) | undefined;
  try {
    const movedError = () =>
      new Error(m(msg("The draft moved to another computer. Review it and send again.")));
    if (!draftWorkReady) throw draftChangedError();
    if (!review && moved) throw movedError();
    const heldForImages = alone ? null : holdComposerSend(target);
    if (heldForImages) {
      const result = await heldForImages;
      if (blocked() || leftToHandSend()) return;
      const readyDraft = store.getComposerDraft(target);
      if (result.status !== "ready" || !readyDraft) throw draftChangedError();
      draft = readyDraft;
    }
    if (typeof target === "string") {
      const settled = await readPendingWorkspaceDefault(target);
      if (blocked()) return;
      if (settled === false || settled === "moved") {
        throw new Error(m(msg("The draft's checkout did not finish.")));
      }
      const live = resolveTarget(target);
      if (live === null) return;
      target = live;
      recoveryTarget = live;
      if (!review && movedEnvironment(delivery, live)) throw movedError();
      if (!alone) assertDraftUnchanged(draft, store.getComposerDraft(target));
    }
    const session = typeof target === "string" ? store.getDraftSession(target) : null;
    if (typeof target === "string" && session === null) return;
    const ref =
      typeof target === "string" && session !== null
        ? scopeThreadRef(session.environmentId, session.threadId)
        : target;
    if (typeof ref === "string") return;
    if (session?.pendingAutoLaunch) throw new Error(m(msg("The draft is already being sent.")));
    const assertDraftAllowsSuperwhisperSend = () => {
      if (
        session !== null &&
        !alone &&
        appAtomRegistry.get(draftFanoutSelectionsAtom(scopedThreadKey(ref))) !== null
      ) {
        throw new Error(m(msg("Review the draft and send it.")));
      }
    };

    const owner = JSON.stringify([ref.environmentId, ref.threadId]);
    if (sendingTargets.has(owner)) {
      throw new Error(m(msg("A Superwhisper recording is already being sent here.")));
    }
    sendingTargets.add(owner);
    try {
      assertDraftAllowsSuperwhisperSend();
      const { input, snapshot } = await prepareSuperwhisperTurn({ ref, session, target, draft });
      if (blocked()) return;
      if (leftToHandSend()) return;
      const commandId = CommandId.make(messageId);
      const createdAt = new Date().toISOString();
      const draftId = typeof target === "string" ? target : null;
      if (session === null) {
        await persistSuperwhisperThreadModes(
          ref,
          input.runtimeMode,
          input.interactionMode,
          createdAt,
        );
      }
      const checkoutUrl = checkoutPullRequestUrlToLink(session);
      const accept = () => {
        if (accepted) return;
        accepted = true;
        if (review) removeLateTranscript(delivery.deliveryId);
        useSuperwhisperStore
          .getState()
          .recordAutoSentFolder(delivery.folderId, delivery.deliveryId, createdAt);
        removeKept?.();
        const selectionTarget = draftId && store.getDraftSession(draftId) ? draftId : ref;
        if (submitted?.accountRouting) acknowledgeAccountRouting(selectionTarget, submitted);
        else acknowledgeComposerSelection(selectionTarget, submitted);
        if (draftId && store.getDraftSession(draftId)) {
          store.markDraftThreadPromoting(draftId, ref);
          store.finalizePromotedDraftThread(draftId);
        }
        releaseDraftAttachments(snapshot.attachments);
        if (session?.newThreadWorkstreamId) {
          void assignNewThreadWorkstream(
            { environmentId: ref.environmentId, id: ref.threadId },
            session.newThreadWorkstreamId,
            () => openSuperwhisperTarget(router, ref),
          );
        }
        const profileId = session ? startedThreadProfileId(session) : null;
        if (profileId !== null) {
          void assignNewThreadProfile(
            { environmentId: ref.environmentId, id: ref.threadId },
            profileId,
          );
        }
        if (checkoutUrl) void linkCheckoutPullRequest(ref, checkoutUrl);
        toastManager.add(
          superwhisperTargetToast({
            type: "success",
            title: m(msg("Sent Superwhisper recording")),
            timeout: SUPERWHISPER_SENT_TOAST_TIMEOUT_MS,
            router,
            target: ref,
            fallbackLabel: input.titleSeed ?? delivery.target.label,
          }),
        );
      };
      recover = (error) => {
        if (accepted || !submitted) return;
        const evidence = pendingSends.get(
          ref.environmentId,
          ref.threadId,
          messageId,
        )?.deliveryEvidence;
        const entry = pendingSends.get(ref.environmentId, ref.threadId, messageId);
        // It may have arrived. Words put back in the draft would go out again as a new message.
        if (entry?.savedKey && entry.delivery === "uncertain") {
          keptPending = true;
          return;
        }
        if (draftId && session && store.getDraftSession(draftId)) {
          if (evidence?.kind === "launch" && evidence.creation.status === "accepted") {
            store.finalizePromotedDraftThread(draftId);
            recoveryTarget = ref;
          } else {
            restoreFailedDraftThread(
              draftId,
              session,
              wasBootstrapThreadDeleted(error) ? newThreadId() : ref.threadId,
            );
          }
        }
        if (alone || resolveLiveComposerDraftTarget(recoveryTarget) === null) return;
        const before = store.getComposerDraft(recoveryTarget);
        restoreClearedComposer(recoveryTarget, submitted, snapshot);
        if (entry) pendingSends.forgetSaved(entry.key);
        const restored = store.getComposerDraft(recoveryTarget);
        removeKept = () => {
          const live = resolveTarget(recoveryTarget);
          if (live === null || !undoComposerRestore(live, before, restored)) return;
          clearComposerCursor(live);
          clearComposerCursor(originalTarget);
        };
        recordDeliveryStep(delivery, "drafted", insertedRange ? { insertedRange } : undefined);
        if (insertedRange) {
          recordComposerCursor(recoveryTarget, submitted.prompt, {
            start: insertedRange.end,
            end: insertedRange.end,
          });
        }
      };
      if (blocked()) return;
      assertDraftAllowsSuperwhisperSend();
      const result = await sendTurn({
        environmentId: ref.environmentId,
        input: { ...input, commandId, createdAt, message: { ...input.message, messageId } },
        beforeDispatch: async () => {
          if (blocked()) throw new Error("Superwhisper delivery ended before dispatch.");
          assertDraftAllowsSuperwhisperSend();
          const stillCurrent =
            resolveTarget(target) !== null &&
            (!draftId || store.getDraftSession(draftId) === session);
          submitted = assertDraftUnchanged(
            draft,
            !stillCurrent ? null : alone ? draft : store.getComposerDraft(target),
          );
          if (draftId) store.markDraftThreadPromoting(draftId, ref);
          useSuperwhisperStore
            .getState()
            .recordAutoSentFolder(delivery.folderId, delivery.deliveryId, createdAt);
          if (!alone) {
            store.clearComposerContent(target);
            clearComposerCursor(target);
            clearComposerCursor(originalTarget);
          }
          flushComposerDraftStorage();
          // A saved message sends itself after a reload, whole. Without one only the words remain.
          if (!review)
            recordDeliveryStep(delivery, hasSavedSend(messageId) ? "handled" : "sending");
          pendingSends.whenAccepted(ref.environmentId, ref.threadId, messageId, accept);
        },
      });
      if (result._tag === "Failure" && !accepted) throw squashAtomCommandFailure(result);
      accept();
    } finally {
      sendingTargets.delete(owner);
    }
  } catch (error) {
    if (!submitted && (blocked() || leftToHandSend())) return;
    recover?.(error);
    if (keptPending) {
      toastManager.add(
        superwhisperTargetToast({
          type: "warning",
          title: m(msg("Message may not have been sent")),
          description: m(
            msg("It is saved on this device. Check that message for recovery options."),
          ),
          router,
          target: watchedRef,
          fallbackLabel: delivery.target.label,
        }),
      );
      return;
    }
    const live = resolveLiveComposerDraftTarget(recoveryTarget);
    if (review) {
      const { environmentId, threadId } = watchedRef ?? {};
      const entry =
        environmentId && threadId && pendingSends.get(environmentId, threadId, messageId);
      if (entry && entry.delivery === "failed") {
        pendingSends.dismiss(entry.key);
        countRefusedLateTranscript(delivery.deliveryId);
      }
    }
    if (alone && !review && !accepted && live !== null) {
      const before = store.getComposerDraft(live)?.prompt ?? "";
      const kept = appendTranscript(before, delivery.text);
      store.setPrompt(live, kept);
      recordDeliveryStep(delivery, "drafted");
      removeKept = () => {
        const current = resolveTarget(live) ?? live;
        if (store.getComposerDraft(current)?.prompt === kept) store.setPrompt(current, before);
      };
    }
    toastManager.add(
      superwhisperTargetToast({
        type: "error",
        title:
          live === null || review
            ? m(msg("Couldn't send Superwhisper recording"))
            : m(msg("Couldn't send Superwhisper recording. Kept in draft.")),
        description: thrownErrorMessage(error, m) ?? undefined,
        router,
        target: live,
        fallbackLabel: delivery.target.label,
      }),
    );
  } finally {
    handSend?.stop();
    // Undo only our own append if cancellation arrived during asynchronous preparation.
    if (!alone && !submitted && blocked()) {
      const live = resolveTarget(originalTarget);
      if (live !== null && store.getComposerDraft(live)?.prompt === prompt) {
        store.setPrompt(live, existing);
        flushComposerDraftStorage();
        if (recordedCursor && existing.length > 0) {
          recordComposerCursor(live, existing, recordedCursor.selection);
        } else if (existing.length === 0) {
          clearComposerCursor(live);
        }
      }
    }
  }
}

/** Sends a reviewed recording by itself. The composer's own draft stays as it is. */
export function sendLateTranscriptAlone(
  review: LateTranscript,
  options: Pick<DispatchOptions, "router" | "sendTurn">,
) {
  return sendTranscript(review.delivery, options, review);
}

export async function dispatchSuperwhisperTranscript(
  delivery: SuperwhisperDeliveryPayload,
  options: DispatchOptions,
) {
  const { deliveryId, armId } = delivery;
  const store = useSuperwhisperStore.getState();
  if (acknowledgedDeliveries.has(deliveryId) || inFlightDeliveries.has(deliveryId)) return;
  if (store.isDeliveryBlocked(delivery)) return;
  inFlightDeliveries.add(deliveryId);
  try {
    const enterDecision = superwhisperEnterDeliveryDecision(armId);
    if (enterDecision && (!(await enterDecision) || store.isDeliveryBlocked(delivery))) return;
    if (
      !handledDeliveries.has(deliveryId) &&
      readDeliveryRecord(delivery).step !== "handled" &&
      !hasSavedSend(messageIdFor(delivery))
    ) {
      if (isQuestionDelivery(delivery)) await deliverQuestionTranscript(delivery, options);
      else await sendTranscript(delivery, options);
      if (store.isDeliveryBlocked(delivery)) return;
      handledDeliveries.add(deliveryId);
    }
    flushComposerDraftStorage();
    recordDeliveryStep(delivery, "handled");
    for (const delay of [0, 50, 150]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (store.isDeliveryBlocked(delivery)) return;
      const result = await options.bridge
        .acknowledgeDelivery({ armId, deliveryId })
        .catch((error) => {
          console.warn("Could not acknowledge Superwhisper delivery.", error);
        });
      if (result?.acknowledged) {
        acknowledgedDeliveries.add(deliveryId);
        store.removeArm(armId, "acknowledged");
        return;
      }
    }
    await store.refreshStatus(options.bridge);
  } catch (error) {
    console.warn("Could not finish Superwhisper delivery.", error);
  } finally {
    inFlightDeliveries.delete(deliveryId);
  }
}
