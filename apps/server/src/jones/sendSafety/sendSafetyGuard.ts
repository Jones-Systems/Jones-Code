/**
 * Guard A: whether a composer draft may start sending. Refuses cross-thread drafts; holds empty
 * drafts, unfinished dictation and a composer still holding its last message; classifies "Wrong
 * message" corrections. Pure and dark: only `sendGraceWindow.ts` calls it, before arming a send.
 */

export type DraftOrigin = "typed" | "dictated" | "pasted";

export interface SendDraft {
  readonly text: string;
  /** The input that last changed the draft. */
  readonly origin: DraftOrigin;
  /**
   * The text this composer last sent, or its leading part. A draft that still starts with it is a
   * composer the earlier message was never cleared from. Null when nothing was sent from it.
   */
  readonly previousDraftPrefix: string | null;
  /**
   * Milliseconds since the dictation engine delivered its last final result. Null when it has
   * delivered none.
   */
  readonly msSinceLastDictationFinal: number | null;
  /** The dictation engine's in-progress marker still ends the text. */
  readonly hasTrailingDictationMarker: boolean;
  /** The thread the send would go to. */
  readonly targetThreadId: string;
  /** The thread whose composer holds the draft. */
  readonly composerThreadId: string;
  /**
   * The client's own detection of a "Wrong message" correction, such as a voice command. The text
   * decides the correction; a flag the text does not confirm holds the send for confirmation.
   */
  readonly hasWrongMessageCorrectionPrefix: boolean;
  /** Attachments make an otherwise empty draft sendable. */
  readonly attachmentCount?: number;
}

/** Refusals cannot be confirmed past: the draft must change first. */
export type SendSafetyRefusalReason = "cross_thread_mismatch" | "missing_thread";

/** Holds keep the draft unsent. All but `empty_draft` can be confirmed by the owner. */
export type SendSafetyHoldReason =
  | "empty_draft"
  | "dictation_incomplete"
  | "dictation_settling"
  | "dictation_clock_unknown"
  | "stale_composer_repeat"
  | "stale_composer_prefix"
  | "correction_signal_mismatch";

/**
 * A "Wrong message" correction. `standalone` is the phrase alone; `replacement` carries the
 * intended message that follows it.
 */
export type WrongMessageCorrection =
  | { readonly kind: "none" }
  | { readonly kind: "standalone" }
  | { readonly kind: "replacement"; readonly replacementText: string };

export type SendSafetyVerdict =
  | {
      readonly decision: "refuse";
      readonly reasons: ReadonlyArray<SendSafetyRefusalReason>;
      readonly correction: WrongMessageCorrection;
    }
  | {
      readonly decision: "hold";
      readonly reasons: ReadonlyArray<SendSafetyHoldReason>;
      /** True when every reason can be confirmed past by an explicit owner resume. */
      readonly confirmable: boolean;
      readonly correction: WrongMessageCorrection;
    }
  | { readonly decision: "allow"; readonly correction: WrongMessageCorrection };

/** A dictation final this recent may still be followed by more text from the same utterance. */
export const DICTATION_SETTLE_MS = 750;
/** Shorter previous messages ("yes", "continue") are often repeated on purpose. */
export const MIN_STALE_PREFIX_LENGTH = 16;

const NOT_CONFIRMABLE: ReadonlySet<SendSafetyHoldReason> = new Set(["empty_draft"]);

// Format characters dictation and paste can leave behind; they carry no content.
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFEFF]/gu;

/** NFKC, invisible characters removed, whitespace runs collapsed and trimmed. */
export const normalizeDraftText = (text: string) =>
  text.normalize("NFKC").replace(INVISIBLE, "").replace(/\s+/gu, " ").trim();

const PHRASE = /^wrong\s+message/iu;
const LINE_BREAK = /^[^\S\n]*\n/u;
// Punctuation that ends the phrase as a statement. A question mark makes it a question.
const STATEMENT_END = /^[^\S\n]*[.!…,;:]+/u;
// A spaced hyphen or a dash. A hyphen joined to the next word ("wrong message-based") is not one.
const DASH = /^[^\S\n]*[-\u2010-\u2015]+(?=\s|$)|^[^\S\n]*[\u2013-\u2015]+/u;
const QUESTION_OR_QUOTE = /^[?"'“”‘’`«»]/u;

const classifyOnce = (text: string): WrongMessageCorrection => {
  const match = PHRASE.exec(text);
  if (match === null) return { kind: "none" };
  let rest = text.slice(match[0].length);
  if (rest.trim() === "") return { kind: "standalone" };
  if (!LINE_BREAK.test(rest)) {
    const separator = STATEMENT_END.exec(rest) ?? DASH.exec(rest);
    // Words straight after the phrase ("wrong message handling") discuss it.
    if (separator === null) return { kind: "none" };
    rest = rest.slice(separator[0].length);
    // "Wrong message!?" is a question, and a quote mark right after the phrase quotes it.
    if (QUESTION_OR_QUOTE.test(rest)) return { kind: "none" };
  }
  const replacementText = rest.trim();
  return replacementText === "" ? { kind: "standalone" } : { kind: "replacement", replacementText };
};

/**
 * M Jones's "Wrong message" convention: the phrase first, in any capitalization, ended by the
 * message end, statement or clause punctuation, a dash or a line break. Quoted, questioned, later
 * or run-together phrases are not corrections. A replacement that is itself one collapses into it.
 */
export const classifyWrongMessageCorrection = (text: string): WrongMessageCorrection => {
  const trimmed = text.normalize("NFKC").replace(INVISIBLE, "").trim();
  let result = classifyOnce(trimmed);
  while (result.kind === "replacement") {
    const inner = classifyOnce(result.replacementText);
    if (inner.kind === "none") return result;
    result = inner;
  }
  return result;
};

const isValidElapsed = (ms: number) => Number.isFinite(ms) && ms >= 0;

/**
 * Evaluates a draft. Refusal outranks holding: a draft for another thread is refused whatever else
 * it holds. Holding never sends; the caller keeps the draft in the composer.
 */
export const evaluateSendSafety = (draft: SendDraft): SendSafetyVerdict => {
  const correction = classifyWrongMessageCorrection(draft.text);

  const refusals: Array<SendSafetyRefusalReason> = [];
  if (draft.targetThreadId.trim() === "" || draft.composerThreadId.trim() === "") {
    refusals.push("missing_thread");
  } else if (draft.composerThreadId !== draft.targetThreadId) {
    refusals.push("cross_thread_mismatch");
  }
  if (refusals.length > 0) return { decision: "refuse", reasons: refusals, correction };

  const holds: Array<SendSafetyHoldReason> = [];
  const text = normalizeDraftText(draft.text);
  const attachments = draft.attachmentCount ?? 0;
  if (text === "" && !(Number.isSafeInteger(attachments) && attachments > 0)) {
    holds.push("empty_draft");
  }

  const elapsed = draft.msSinceLastDictationFinal;
  if (draft.hasTrailingDictationMarker || (draft.origin === "dictated" && elapsed === null)) {
    holds.push("dictation_incomplete");
  }
  if (elapsed !== null) {
    if (!isValidElapsed(elapsed)) holds.push("dictation_clock_unknown");
    else if (elapsed < DICTATION_SETTLE_MS) holds.push("dictation_settling");
  }

  const previous =
    draft.previousDraftPrefix === null ? "" : normalizeDraftText(draft.previousDraftPrefix);
  if (previous.length >= MIN_STALE_PREFIX_LENGTH) {
    if (text === previous) holds.push("stale_composer_repeat");
    else if (text.startsWith(previous)) holds.push("stale_composer_prefix");
  }

  if (draft.hasWrongMessageCorrectionPrefix && correction.kind === "none") {
    holds.push("correction_signal_mismatch");
  }

  if (holds.length === 0) return { decision: "allow", correction };
  return {
    decision: "hold",
    reasons: holds,
    confirmable: holds.every((reason) => !NOT_CONFIRMABLE.has(reason)),
    correction,
  };
};
