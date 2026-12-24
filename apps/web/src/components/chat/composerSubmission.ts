import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { mSource, getLocale, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

import {
  composerSubmissionIntentForKey,
  type ComposerSubmissionIntent,
} from "../../composer-logic";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
};

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = mSource,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptLengthValidationMessage(options.providerInput ?? options.prompt, resolve)
    : null;
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function isComposerSubmissionBlocked(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
}): boolean {
  return input.submissionTarget === "pending-user-input"
    ? input.attachmentBlockReason !== null || input.environmentUnavailable
    : input.noProviderAvailable || input.sendDisabledReason !== null;
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    resolve?: MessageResolver;
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const validationMessage = getComposerSubmissionValidationMessage(options, options.resolve);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}

export function handleComposerEnter(options: {
  event: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey" | "isComposing" | "keyCode" | "repeat"
  >;
  intent: Omit<Parameters<typeof composerSubmissionIntentForKey>[0], "event">;
  hasDraftContext: boolean;
  queueActionDisabled: boolean;
  onSteerNextQueuedMessage: () => boolean;
  onSubmit: (intent: ComposerSubmissionIntent) => void;
}): boolean {
  const { event } = options;
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return false;
  const intent = composerSubmissionIntentForKey({ ...options.intent, event });
  if (
    (intent === null || intent === "foreground") &&
    !options.intent.isSoftwareKeyboardOpen &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    options.intent.prompt === "" &&
    !options.hasDraftContext &&
    !options.queueActionDisabled
  ) {
    // Held Enter must not drain the queue after a completed send. The queue's
    // existing steer lock also covers a row action racing a fresh key press.
    if (event.repeat || options.onSteerNextQueuedMessage()) return true;
  }
  if (!intent) return false;
  options.onSubmit(intent);
  return true;
}
