import {
  answerDraftKey,
  type AnswerDraftQuestion,
  type AnswerDraftStore,
  type LocalAnswerDraft,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";

import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";

/** `userInputDraftKey` is a JSON triple; the shared store keys the same request as `env:thread:request`. */
function sharedKeyFromLocalKey(localKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(localKey);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed.every((part) => typeof part === "string")
    ) {
      return answerDraftKey(parsed[0] as string, parsed[1] as string, parsed[2] as string);
    }
  } catch {
    // Not a request key.
  }
  return null;
}

function localKeyFromSharedKey(key: string): string | null {
  const first = key.indexOf(":");
  const second = key.indexOf(":", first + 1);
  if (first < 0 || second < 0) return null;
  return userInputDraftKey(
    key.slice(0, first),
    key.slice(first + 1, second),
    key.slice(second + 1),
  );
}

/** Only what the user edited is shared; attachment counts are derived from each window's own drafts. */
function editedAnswers(
  answers: Record<string, { selectedOptionValues?: ReadonlyArray<string>; customAnswer?: string }>,
): Record<string, AnswerDraftQuestion> {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, answer]) => [
      questionId,
      {
        ...(answer.selectedOptionValues === undefined
          ? {}
          : { selectedOptionValues: [...answer.selectedOptionValues] }),
        ...(answer.customAnswer === undefined ? {} : { customAnswer: answer.customAnswer }),
      },
    ]),
  );
}

/** This window's draft for a shared key, for recreating a shared entry that was pruned. */
export function readLocalAnswerDraft(key: string): LocalAnswerDraft | undefined {
  const localKey = localKeyFromSharedKey(key);
  if (localKey === null) return undefined;
  return {
    answers: editedAnswers(usePendingUserInputAnswers.getState()[localKey] ?? {}),
    questionIndex: usePendingUserInputQuestionIndex.getState()[localKey] ?? 0,
  };
}

function sameAnswers(
  left: Record<string, AnswerDraftQuestion>,
  right: Record<string, AnswerDraftQuestion>,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Mirrors the window's answer drafts (the ones the inline composer and the dock already edit)
 * into the shared store, which carries them to the app's other windows, and applies drafts that
 * arrive from other windows. The existing draft stores stay the one place this window edits, so
 * the inline composer needs no other change. Returns its unsubscribe.
 */
export function startAnswerDraftBridge(shared: AnswerDraftStore): () => void {
  let applyingRemote = false;

  const adoptExisting = () => {
    for (const [localKey, answers] of Object.entries(usePendingUserInputAnswers.getState())) {
      const key = sharedKeyFromLocalKey(localKey);
      if (key !== null && shared.get(key) === undefined) {
        shared.replaceAnswers(key, editedAnswers(answers));
      }
    }
  };

  const stopAnswers = usePendingUserInputAnswers.subscribe((state, previous) => {
    if (applyingRemote) return;
    for (const [localKey, answers] of Object.entries(state)) {
      if (previous[localKey] === answers) continue;
      const key = sharedKeyFromLocalKey(localKey);
      if (key === null) continue;
      const edited = editedAnswers(answers);
      const current = shared.get(key);
      if (current === undefined || !sameAnswers(current.answers, edited)) {
        shared.replaceAnswers(key, edited);
      }
    }
    for (const localKey of Object.keys(previous)) {
      if (localKey in state) continue;
      const key = sharedKeyFromLocalKey(localKey);
      if (key !== null) shared.remove(key);
    }
  });

  const stopIndex = usePendingUserInputQuestionIndex.subscribe((state, previous) => {
    if (applyingRemote) return;
    for (const [localKey, index] of Object.entries(state)) {
      if (previous[localKey] === index) continue;
      const key = sharedKeyFromLocalKey(localKey);
      if (key !== null) shared.setQuestionIndex(key, index);
    }
  });

  const applyShared = () => {
    applyingRemote = true;
    try {
      const answersByKey = usePendingUserInputAnswers.getState();
      const indexByKey = usePendingUserInputQuestionIndex.getState();
      const nextAnswers = { ...answersByKey };
      const nextIndex = { ...indexByKey };
      let answersChanged = false;
      let indexChanged = false;
      for (const key of shared.keys()) {
        const entry = shared.get(key);
        const localKey = localKeyFromSharedKey(key);
        if (entry === undefined || localKey === null) continue;
        const local = answersByKey[localKey];
        if (
          local === undefined
            ? Object.keys(entry.answers).length > 0
            : !sameAnswers(editedAnswers(local), entry.answers)
        ) {
          nextAnswers[localKey] = { ...entry.answers };
          answersChanged = true;
        }
        if ((indexByKey[localKey] ?? 0) !== entry.questionIndex) {
          nextIndex[localKey] = entry.questionIndex;
          indexChanged = true;
        }
      }
      if (answersChanged) usePendingUserInputAnswers.setState(nextAnswers, true);
      if (indexChanged) usePendingUserInputQuestionIndex.setState(nextIndex, true);
    } finally {
      applyingRemote = false;
    }
  };
  const stopShared = shared.subscribe(applyShared);

  adoptExisting();
  return () => {
    stopAnswers();
    stopIndex();
    stopShared();
  };
}
