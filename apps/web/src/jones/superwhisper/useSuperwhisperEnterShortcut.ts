import type { AnyRouter } from "@tanstack/react-router";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { use, useEffect, useEffectEvent, type RefObject } from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import {
  eventPathContainsSelector,
  shouldRedirectInputToComposer,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "../../components/chat/composerFocusRedirect";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { armSuperwhisperTarget } from "./armSuperwhisperTarget";
import {
  getDesktopSuperwhisperBridge,
  resolveSuperwhisperTargetKey,
  useSuperwhisperStore,
} from "./superwhisperStore";

/** A slower answer counts as no recording, so Enter never appears stuck. */
const CHECK_TIMEOUT_MS = 1_000;
const PANE_SELECTOR = "[data-side-chat-pane]";
const QUESTION_CARD_SELECTOR = "[data-question-answer-card]";
const ANSWER_FIELD_SELECTOR = `${QUESTION_CARD_SELECTOR} textarea`;
// Roles that own Enter beyond the ones type-to-focus already leaves alone.
const ENTER_OWNER_SELECTOR = [
  "iframe",
  "webview",
  "label",
  ...[
    "combobox",
    "dialog",
    "grid",
    "link",
    "listbox",
    "menu",
    "menuitemcheckbox",
    "menuitemradio",
    "separator",
    "slider",
    "tree",
    "treeitem",
  ].map((role) => `[role="${role}"]`),
].join(",");

/** Enter presses handed back to the editor after a check found no recording. */
const replayed = new WeakSet<Event>();

/**
 * Reads, at the key press, whether nothing else claims Enter. For the thread, the composer must
 * also be empty.
 */
export type CanCaptureOnEnter = (target: "thread" | "question") => boolean;

function isPlainEnter(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}

function isCaptureActive(key: string): boolean {
  const state = useSuperwhisperStore.getState();
  return state.pendingByTarget[key] !== undefined || state.armIdByTargetKey[key] !== undefined;
}

async function isRecordingAvailable(
  detect: NonNullable<DesktopSuperwhisperBridge["detectRecording"]>,
): Promise<boolean> {
  const timeout = Promise.withResolvers<false>();
  const timer = window.setTimeout(() => timeout.resolve(false), CHECK_TIMEOUT_MS);
  try {
    return await Promise.race([detect().then((result) => result.available), timeout.promise]);
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

function replayEnter(target: Element, event: KeyboardEvent) {
  const view = target.ownerDocument.defaultView;
  if (!view || !target.isConnected) return;
  const copy = new view.KeyboardEvent("keydown", {
    key: event.key,
    code: event.code,
    location: event.location,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  replayed.add(copy);
  target.dispatchEvent(copy);
}

/** What an Enter would record for. `id` changes when the open thread or question does. */
interface EnterCapture {
  readonly form: HTMLFormElement;
  readonly id: string;
  readonly active: boolean;
  readonly arm: () => void;
}

/**
 * Plain Enter arms a running recording and never cancels one. It records for the open question
 * from the question's answer box or the page, and for the thread from the composer. The desktop
 * check is asynchronous, so an empty field's Enter is held, then replayed to its usual handlers if
 * nothing is recording. One listener serves both targets, so a press never arms the two.
 */
export function useSuperwhisperEnterShortcut(input: {
  readonly target: SuperwhisperTarget;
  readonly router: AnyRouter;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly disabled: boolean;
  readonly canCaptureOnEnter: CanCaptureOnEnter | undefined;
}) {
  const view = useOwnerWindow();
  const hidden = use(HiddenThreadContext);
  const enabled = !hidden && input.canCaptureOnEnter !== undefined;

  const readCapture = useEffectEvent(
    (from: "composer" | "answer" | "page"): EnterCapture | null => {
      const button = input.buttonRef.current;
      const form = button?.form;
      if (
        !form ||
        button.closest("[inert]") ||
        !button.checkVisibility({ visibilityProperty: true }) ||
        isCommandPaletteOpen(view) ||
        view.document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null
      )
        return null;
      const card = from === "composer" ? null : form.querySelector(QUESTION_CARD_SELECTOR);
      if (card) {
        // The card's own button already knows the open question and whether it can be recorded.
        const recorder = card.querySelector<HTMLButtonElement>("button[data-question-capture]");
        const { questionRequest, questionId } = recorder?.dataset ?? {};
        if (!recorder || recorder.disabled || !questionRequest || !questionId) return null;
        if (!input.canCaptureOnEnter?.("question")) return null;
        return {
          form,
          id: `${questionRequest} ${questionId}`,
          active: isCaptureActive(questionRequest),
          arm: () => recorder.click(),
        };
      }
      if (from === "answer" || input.disabled || !input.canCaptureOnEnter?.("thread")) return null;
      const key = resolveSuperwhisperTargetKey(input.target);
      return {
        form,
        id: key,
        active: isCaptureActive(key),
        arm: () => void armSuperwhisperTarget(input.target, input.router),
      };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Enter in the window that shows this composer
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    let lastPressed: Element | null = null;

    const check = async (
      detect: NonNullable<DesktopSuperwhisperBridge["detectRecording"]>,
      { id }: EnterCapture,
      read: () => EnterCapture | null,
      onUnavailable?: () => void,
    ) => {
      checking = true;
      const available = await isRecordingAvailable(detect);
      checking = false;
      const capture = signal.aborted ? null : read();
      if (capture?.id !== id || capture.active) return;
      if (available) capture.arm();
      else onUnavailable?.();
    };

    const onFieldKeyDown = (event: KeyboardEvent) => {
      const { target } = event;
      if (replayed.has(event) || event.defaultPrevented || !isPlainEnter(event)) return;
      if (!isElementOfAnyWindow(target)) return;
      const answer = target.matches(ANSWER_FIELD_SELECTOR) ? (target as HTMLTextAreaElement) : null;
      if (
        !answer &&
        (!target.closest('[data-testid="composer-editor"]') ||
          target.closest("textarea, input, button"))
      )
        return;
      const detect = getDesktopSuperwhisperBridge()?.detectRecording;
      if (!detect) return;
      const read = () => {
        if (!answer) return readCapture("composer");
        return answer.value.trim() === "" ? readCapture("answer") : null;
      };
      const capture = read();
      if (!capture?.form.contains(target)) return;
      // During a recording, Enter in an answer still moves on to the next question.
      const held = checking || (capture.active && !answer);
      if (!held && (event.repeat || capture.active)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!held) void check(detect, capture, read, () => replayEnter(target, event));
    };

    // Bubbling lets the focused element handle Enter first.
    const onPageKeyDown = (event: KeyboardEvent) => {
      const { target } = event;
      if (checking || event.repeat || !isPlainEnter(event)) return;
      if (!isElementOfAnyWindow(target) || !shouldRedirectInputToComposer(event)) return;
      if (eventPathContainsSelector(event, ENTER_OWNER_SELECTOR)) return;
      if (getTerminalFocusOwner(view.document) !== null) return;
      const detect = getDesktopSuperwhisperBridge()?.detectRecording;
      if (!detect) return;
      const read = () => readCapture("page");
      const capture = read();
      if (!capture || capture.active) return;
      // With nothing focused, the pane clicked last is the one being read.
      const unfocused = target === view.document.body || target === view.document.documentElement;
      const owner = unfocused && lastPressed?.isConnected ? lastPressed : target;
      if (owner.closest(PANE_SELECTOR) !== capture.form.closest(PANE_SELECTOR)) return;
      // The notification stack shows other threads' questions.
      if (owner.closest('[data-slot="attention-dock"]')) return;
      void check(detect, capture, read);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 0 && isElementOfAnyWindow(event.target)) lastPressed = event.target;
    };

    view.addEventListener("keydown", onFieldKeyDown, { capture: true, signal });
    view.addEventListener("keydown", onPageKeyDown, { signal });
    view.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
    return () => controller.abort();
  }, [enabled, view]);
}
