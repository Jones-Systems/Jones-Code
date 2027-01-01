import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { dismissedNotificationKey } from "@t3tools/client-runtime/jones/attention-notifications";
import {
  derivePendingThreadRequests,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { AnyRouter } from "@tanstack/react-router";
import { msg, part, plural } from "gt-react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readPendingUserInputDraft } from "../../components/chat/usePendingThreadRequests";
import { toastManager } from "../../components/ui/toast";
import { getActiveLocale, m } from "../i18n/messages";
import { isEditableFocused } from "../../lib/editableFocus";
import {
  hasActiveVoiceInputForQuestionRequest,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { derivePendingUserInputs, type PendingUserInput } from "../../session-logic";
import { readEnvironment } from "../../state/environments";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { markAnsweredLocally } from "../attentionNotifications/attentionStores";
import { unansweredQuestionIndexes } from "../questionAnswer/realAnswers";
import {
  submitUserInputResponse,
  type RespondToUserInput,
} from "../questionAnswer/submitUserInputResponse";
import { archivedThreadText, deletedThreadText } from "./superwhisperPresentation";
import { holdQuestionDraftForReview, questionDraftNeedsReview } from "./questionCaptures";
import { superwhisperTargetToast } from "./SuperwhisperToastLink";

const THREAD_LOAD_TIMEOUT_MS = 8_000;
const TYPING_PAUSE_MS = 5_000;

export interface QuestionRequestRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly requestId: string;
}

/** A recording's text is in these answers, and the request may now be complete. */
export interface QuestionFill extends QuestionRequestRef {
  /** Question id to its whole written answer, including what was there before. */
  readonly answers: Readonly<Record<string, string>>;
  /** The recording could not be split, so each question has all of it. */
  readonly shared: boolean;
  /** Names the thread in a notice once its own title is gone. */
  readonly label: string | undefined;
}

export interface FinishQuestionFillOptions {
  readonly router?: AnyRouter | undefined;
  readonly respondToUserInput: RespondToUserInput;
}

let lastTypedAt = Number.NEGATIVE_INFINITY;
let typingDocument: Document | undefined;

export function trackTyping(owner: Document = document): () => void {
  const typed = () => {
    typingDocument = owner;
    lastTypedAt = Date.now();
  };
  owner.addEventListener("input", typed, true);
  return () => {
    owner.removeEventListener("input", typed, true);
    if (typingDocument === owner) typingDocument = undefined;
  };
}

/** Why a thread takes no more messages. */
export type RemovedThread = "archived" | "deleted";

/** A draft in this window is still becoming this thread, so the server may not have it yet. */
function isBeingCreated(ref: ScopedThreadRef): boolean {
  const drafts = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
  const key = scopedThreadKey(ref);
  return drafts.some(({ promotedTo }) => promotedTo && scopedThreadKey(promotedTo) === key);
}

async function withLoadedThread<A>(
  ref: ScopedThreadRef,
  use: (state: {
    readonly projection: ThreadStructure | null;
    readonly live: boolean;
    readonly removed: RemovedThread | null;
  }) => Promise<A> | A,
): Promise<A> {
  const statusAtom = environmentThreadDetails.statusAtom(ref);
  const threadAtom = environmentThreadDetails.quietThreadAtom(ref);
  const unmounts = [appAtomRegistry.mount(statusAtom), appAtomRegistry.mount(threadAtom)];
  try {
    // "deleted" can also mean that the thread is not created yet, so it gets time to appear. The
    // server sends one that was deleted earlier, with the date. One deleted while it was open stays
    // "deleted" without any.
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: statusAtom,
      predicate: (status) => status === "live",
      timeoutMs: THREAD_LOAD_TIMEOUT_MS,
    });
    const status = appAtomRegistry.get(statusAtom);
    const projection = appAtomRegistry.get(threadAtom)?.projection ?? null;
    const thread = projection?.thread;
    return await use({
      projection,
      live: status === "live",
      removed: (thread ? thread.deletedAt !== null : status === "deleted" && !isBeingCreated(ref))
        ? "deleted"
        : thread && thread.archivedAt !== null
          ? "archived"
          : null,
    });
  } finally {
    for (const unmount of unmounts) unmount();
  }
}

/** The lists leave such a thread out, as they do one that has not loaded, so its detail decides. */
export async function readRemovedThread(ref: ScopedThreadRef): Promise<RemovedThread | null> {
  if (readThreadShell(ref) !== null) return null;
  return withLoadedThread(ref, ({ removed }) => removed);
}

/** Loads a thread that may not be open, and keeps it loaded while `use` runs. */
export async function withPendingQuestionRequest<A>(
  { environmentId, threadId, requestId }: QuestionRequestRef,
  use: (state: {
    readonly ref: ScopedThreadRef;
    /** Null once the request is answered, dismissed or gone, or when the thread did not load. */
    readonly request: PendingUserInput | null;
    readonly modelSelection: ModelSelection | undefined;
    readonly live: boolean;
    readonly loaded: boolean;
    readonly removed: RemovedThread | null;
  }) => Promise<A> | A,
): Promise<A> {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  return withLoadedThread(ref, ({ projection, live, removed }) => {
    const request =
      projection === null
        ? undefined
        : derivePendingUserInputs(derivePendingThreadRequests(projection).userInputs).find(
            (input) => input.requestId === requestId,
          );
    return use({
      ref,
      request: request ?? null,
      modelSelection: projection?.thread.modelSelection,
      live,
      loaded: projection !== null,
      removed,
    });
  });
}

export function readQuestionAnswers(ref: ScopedThreadRef, request: PendingUserInput) {
  return readPendingUserInputDraft({
    environmentId: ref.environmentId,
    activeThreadId: ref.threadId,
    activePendingUserInput: request,
    supportsQuestionAttachments: readEnvironment(ref.environmentId)?.serverConfig != null,
  });
}

function filledToastTitle(request: PendingUserInput, fill: QuestionFill, left: number) {
  const numbers = request.questions.flatMap((question, index) =>
    question.id in fill.answers ? [String(index + 1)] : [],
  );
  const questions = new Intl.ListFormat(getActiveLocale()).format(numbers);
  const count = numbers.length;
  if (left > 0) {
    return m(
      msg`Added to ${plural(
        { count },
        {
          one: part`question ${{ questions }}`,
          other: part`questions ${{ questions }}`,
        },
      )}. ${plural(
        { left },
        { one: part`${{ left }} question left.`, other: part`${{ left }} questions left.` },
      )}`,
    );
  }
  return m(
    msg`Added to ${plural(
      { count },
      { one: part`question ${{ questions }}`, other: part`questions ${{ questions }}` },
    )}. Review and send.`,
  );
}

/** The thread was removed once its question had the words, so nothing may be sent to it. */
function removedAfterFillText(
  removed: RemovedThread,
  ref: ScopedThreadRef,
  { answers }: QuestionFill,
  isOpen: boolean,
): readonly [title: string, description: string] | null {
  if (removed === "deleted") return deletedThreadText();
  if (isOpen) {
    return [m(msg("Couldn't send your answers. They're still filled in.")), archivedThreadText()];
  }
  // Archiving closes the question, and its unsent answers then move to the thread's draft.
  const draft = useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";
  return Object.values(answers).some((answer) => draft.includes(answer.trim()))
    ? [m(msg("Superwhisper recording kept in draft")), archivedThreadText()]
    : null;
}

/** Sends the request if the recording completed it. Otherwise shows what is left to answer. */
export async function finishQuestionFill(
  fill: QuestionFill,
  { router, respondToUserInput }: FinishQuestionFillOptions,
): Promise<void> {
  await withPendingQuestionRequest(fill, async (state) => {
    const { ref, request, modelSelection, live, removed } = state;
    if (removed) {
      const text = removedAfterFillText(removed, ref, fill, request !== null);
      if (!text) return;
      const [title, description] = text;
      const shown = { title, description, router, target: null, fallbackLabel: fill.label };
      toastManager.add(superwhisperTargetToast({ type: "warning", ...shown }));
      return;
    }
    if (request === null) return;
    const { environmentId, threadId } = ref;
    const { requestId } = request;
    const draft = readQuestionAnswers(ref, request);
    const key = userInputDraftKey(environmentId, threadId, requestId);
    const filled = Object.entries(fill.answers);
    if (
      fill.shared ||
      !live ||
      filled.length === 0 ||
      filled.some(
        ([id, text]) =>
          !request.questions.some(
            (question) => question.id === id && question.allowCustomAnswer !== false,
          ) || draft.activePendingDraftAnswers[id]?.customAnswer !== text,
      )
    ) {
      holdQuestionDraftForReview(key);
    }
    const review = questionDraftNeedsReview(key);
    const unanswered = unansweredQuestionIndexes(request, draft.activePendingDraftAnswers);
    const toast = (input: {
      type: "success" | "warning" | "error";
      title: string;
      description?: string | undefined;
      timeout?: number;
    }) =>
      toastManager.add(
        superwhisperTargetToast({ ...input, router, target: ref, fallbackLabel: undefined }),
      );
    if (
      !review &&
      unanswered.length === 0 &&
      draft.activePendingResolvedAnswers !== null &&
      !hasActiveVoiceInputForQuestionRequest(environmentId, threadId, requestId, request.questions)
    ) {
      let failure: string | null = null;
      markAnsweredLocally(dismissedNotificationKey(environmentId, requestId));
      const result = await submitUserInputResponse({
        environmentId,
        threadId,
        request,
        answers: draft.activePendingResolvedAnswers,
        composerDraftTarget: ref,
        savedModelSelection: modelSelection,
        respond: respondToUserInput,
        setThreadError: (_threadId, error) => {
          failure = error;
        },
        fromRecording: true,
      });
      if (result?._tag === "Success") {
        toast({ type: "success", title: m(msg("Sent Superwhisper recording")), timeout: 2_500 });
        return;
      }
      if (result || failure !== null) {
        toast({
          type: "error",
          title: m(msg("Couldn't send your answers. They're still filled in.")),
          description: failure ?? undefined,
        });
        return;
      }
    }
    const next = unanswered[0];
    const typing =
      Date.now() - lastTypedAt < TYPING_PAUSE_MS &&
      isEditableFocused(typingDocument?.activeElement);
    if (next !== undefined && !typing) {
      usePendingUserInputQuestionIndex.setState({
        [key]: next,
      });
    }
    toast({
      type: review ? "warning" : "success",
      title: filledToastTitle(request, fill, unanswered.length),
      description: fill.shared
        ? m(msg("The recording couldn't be split, so each question has all of it."))
        : review
          ? m(msg("Review the recorded answers before sending."))
          : undefined,
    });
  });
}
