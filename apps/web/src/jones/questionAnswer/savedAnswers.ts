import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Unsent answers by question, for each request's `userInputDraftKey`. */
type AnswersByRequest = Record<string, Record<string, PendingUserInputDraftAnswer>>;

// One entry per request, so windows editing different questions do not overwrite each other.
const KEY_PREFIX = "jones:question-answers:";

// Attachments are saved with the question's own draft, so only the text and the choice go here.
const SavedAnswers = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      customAnswer: Schema.optionalKey(Schema.String),
      selectedOptionValues: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
);
const decodeAnswers = Schema.decodeOption(SavedAnswers);
const encodeAnswers = Schema.encodeSync(SavedAnswers);

function savedKeys(prefix: string): string[] {
  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index++) {
    const key = window.localStorage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

/** The answers that were unsent when this page was last open. */
export function readSavedAnswers(): AnswersByRequest {
  try {
    return Object.fromEntries(
      savedKeys(KEY_PREFIX).flatMap((key) => {
        const answers = decodeAnswers(window.localStorage.getItem(key) ?? "");
        return Option.isSome(answers) ? [[key.slice(KEY_PREFIX.length), answers.value]] : [];
      }),
    );
  } catch {
    // Without storage, answers last until the page reloads.
    return {};
  }
}

/** Store listener that saves each request whose answers changed and drops each that is gone. */
export function saveChangedAnswers(state: AnswersByRequest, previous: AnswersByRequest): void {
  for (const requestKey of new Set([...Object.keys(previous), ...Object.keys(state)])) {
    const answers = state[requestKey];
    if (answers === previous[requestKey]) continue;
    try {
      const key = KEY_PREFIX + requestKey;
      if (answers === undefined) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, encodeAnswers(answers));
    } catch {
      // Without storage, or without room in it, answers last until the page reloads.
    }
  }
}

/** Forgets a removed environment's answers, whose questions can no longer close. */
export function clearSavedAnswers(environmentId: EnvironmentId): void {
  try {
    // Request keys are JSON arrays that start with the environment.
    const prefix = `${KEY_PREFIX}${JSON.stringify([environmentId]).slice(0, -1)},`;
    for (const key of savedKeys(prefix)) window.localStorage.removeItem(key);
  } catch {
    // Without storage there is nothing to forget.
  }
}
