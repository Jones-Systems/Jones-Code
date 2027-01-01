import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  getSuperwhisperTargetKey,
  type SuperwhisperArmState,
  type SuperwhisperArmStatus,
  type SuperwhisperQuestionTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { create } from "zustand";
import { usePendingUserInputAnswers } from "../../questionAttachments";
import { useQuestionMarks } from "./questionMarks";
import type { QuestionMark } from "./splitTranscript";
import { useSuperwhisperStore } from "./superwhisperStore";

// The review belongs to the whole answer draft. Another recording, an option pick or a
// renderer reload must not turn an earlier uncertain answer into permission to send.
const reviewPrefix = "jones.superwhisper.review:";
const heldDrafts = new Set<string>();

export function holdQuestionDraftForReview(key: string) {
  heldDrafts.add(key);
  try {
    globalThis.localStorage?.setItem(reviewPrefix + key, "1");
  } catch {
    // The in-memory hold still applies when the browser can't save the draft.
  }
}

export function questionDraftNeedsReview(key: string): boolean {
  if (heldDrafts.has(key)) return true;
  try {
    return globalThis.localStorage?.getItem(reviewPrefix + key) === "1";
  } catch {
    return true;
  }
}

usePendingUserInputAnswers.subscribe((answers, previous) => {
  for (const key of Object.keys(previous)) {
    if (key in answers) continue;
    heldDrafts.delete(key);
    try {
      globalThis.localStorage?.removeItem(reviewPrefix + key);
    } catch {
      // A stale hold only requires a manual send.
    }
  }
});

export interface QuestionCapture {
  readonly phase: SuperwhisperArmState | "starting" | "cancelling" | "settled";
  /** In press order, never empty. The last one is the question being answered now. */
  readonly marks: ReadonlyArray<QuestionMark>;
}

export interface QuestionCapturesState {
  /** The desktop records, and can record for a question. */
  readonly supported: boolean;
  /** Keyed by request, through `getSuperwhisperTargetKey`. */
  readonly captures: Readonly<Record<string, QuestionCapture>>;
}

/** The question the capture started on, for a capture whose marks are missing. */
export function questionMarksForArm(
  arm: Pick<SuperwhisperArmStatus, "armId" | "armedAt"> & {
    readonly target: SuperwhisperQuestionTarget;
  },
): ReadonlyArray<QuestionMark> {
  const entry = useQuestionMarks.getState().entries[getSuperwhisperTargetKey(arm.target)];
  // Marks pressed while the capture was starting name no capture yet.
  return entry && (entry.armId === arm.armId || entry.armId === null)
    ? entry.marks
    : [{ questionId: arm.target.questionId, pressedAt: Date.parse(arm.armedAt) || 0 }];
}

function derive(): QuestionCapturesState {
  const { supported, questionTargets, armsById, armIdByTargetKey, pendingByTarget } =
    useSuperwhisperStore.getState();
  const { entries, settledArmIds } = useQuestionMarks.getState();
  const captures: Record<string, QuestionCapture> = {};
  for (const key of new Set([...Object.keys(armIdByTargetKey), ...Object.keys(pendingByTarget)])) {
    if (!key.startsWith("question:")) continue;
    const arm = armsById[armIdByTargetKey[key] ?? ""];
    const pending = pendingByTarget[key]?.phase;
    if (arm?.target.kind === "question") {
      captures[key] = {
        phase: settledArmIds.has(arm.armId)
          ? "settled"
          : arm.state !== "delivering" &&
              (pending === "cancel-requested" || pending === "cancelling")
            ? "cancelling"
            : arm.state,
        marks: questionMarksForArm({ ...arm, target: arm.target }),
      };
    } else if (pending && entries[key]) {
      captures[key] = {
        phase: pending === "starting" ? "starting" : "cancelling",
        marks: entries[key].marks,
      };
    }
  }
  return { supported: supported && questionTargets, captures };
}

/** Inline, docked and portal cards share the main renderer's recorder. */
export const useQuestionCaptures = create<QuestionCapturesState>(derive);

/** Most recorder updates change no question, so cards re-render only for a real difference. */
function applyQuestionCaptures(next: QuestionCapturesState) {
  if (JSON.stringify(next) !== JSON.stringify(useQuestionCaptures.getState())) {
    useQuestionCaptures.setState(next);
  }
}
const refresh = () => applyQuestionCaptures(derive());
useSuperwhisperStore.subscribe(refresh);
useQuestionMarks.subscribe(refresh);

/** A recording still owes this request text, so nothing may send it yet. */
export function isQuestionCaptureActive(
  capture: QuestionCapture | null | undefined,
): capture is QuestionCapture {
  return capture != null && capture.phase !== "settled";
}

export function captureCoversQuestion(
  capture: QuestionCapture | null | undefined,
  questionId: string,
): boolean {
  return (
    isQuestionCaptureActive(capture) && capture.marks.some((mark) => mark.questionId === questionId)
  );
}

export function readQuestionCapture(
  request: Pick<SuperwhisperQuestionTarget, "environmentId" | "threadId" | "requestId">,
): QuestionCapture | undefined {
  const key = getSuperwhisperTargetKey({ kind: "question", questionId: "", ...request });
  return useQuestionCaptures.getState().captures[key];
}

export function useQuestionCapture(target: SuperwhisperQuestionTarget): QuestionCapture | null {
  const key = getSuperwhisperTargetKey(target);
  return useQuestionCaptures((state) => state.captures[key] ?? null);
}

/** The questions an active recording answers, for the card's progress marks. */
export function useCapturedQuestionIds(
  { environmentId, threadId }: ScopedThreadRef,
  requestId: string,
): ReadonlySet<string> | undefined {
  const target = { kind: "question", environmentId, threadId, requestId, questionId: "" } as const;
  const capture = useQuestionCapture(target);
  return isQuestionCaptureActive(capture)
    ? new Set(capture.marks.map(({ questionId }) => questionId))
    : undefined;
}
