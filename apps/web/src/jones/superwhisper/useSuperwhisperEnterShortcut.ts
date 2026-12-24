import type { AnyRouter } from "@tanstack/react-router";
import type { DesktopSuperwhisperBridge, SuperwhisperTarget } from "@t3tools/contracts";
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

function isCaptureActive(target: SuperwhisperTarget): boolean {
  const state = useSuperwhisperStore.getState();
  const key = resolveSuperwhisperTargetKey(target, state);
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

/**
 * Plain Enter captures a Superwhisper recording that is already under way, as a click on the
 * button would, but never cancels a capture.
 *
 * Asking the desktop is asynchronous while keydown handling is not. In the empty editor the key
 * is therefore held back and replayed when there is no recording, so Resume, queue steering and
 * newlines keep their own handlers. Elsewhere on the page Enter has no action to hold back.
 */
export function useSuperwhisperEnterShortcut(input: {
  readonly target: SuperwhisperTarget;
  readonly router: AnyRouter;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly disabled: boolean;
  /** Reads, at the key press, whether the composer is empty and nothing else claims Enter. */
  readonly canCaptureOnEnter: (() => boolean) | undefined;
}) {
  const view = useOwnerWindow();
  const hidden = use(HiddenThreadContext);
  const enabled = !input.disabled && !hidden && input.canCaptureOnEnter !== undefined;

  const readForm = useEffectEvent((): HTMLFormElement | null => {
    const button = input.buttonRef.current;
    const ready =
      button !== null &&
      !button.closest("[inert]") &&
      button.checkVisibility({ visibilityProperty: true }) &&
      !isCommandPaletteOpen(view) &&
      view.document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) === null &&
      input.canCaptureOnEnter?.() === true;
    return ready ? button.form : null;
  });
  const readCapture = useEffectEvent(() => ({
    key: resolveSuperwhisperTargetKey(input.target),
    active: isCaptureActive(input.target),
  }));
  const arm = useEffectEvent(() => void armSuperwhisperTarget(input.target, input.router));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Enter in the window that shows this composer
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    let lastPressed: Element | null = null;

    const check = async (
      detect: NonNullable<DesktopSuperwhisperBridge["detectRecording"]>,
      onUnavailable?: () => void,
    ) => {
      const { key } = readCapture();
      checking = true;
      const available = await isRecordingAvailable(detect);
      checking = false;
      if (signal.aborted || readForm() === null) return;
      const capture = readCapture();
      if (capture.key !== key || capture.active) return;
      if (available) arm();
      else onUnavailable?.();
    };

    const onEditorKeyDown = (event: KeyboardEvent) => {
      const { target } = event;
      if (replayed.has(event) || event.defaultPrevented || !isPlainEnter(event)) return;
      if (
        !isElementOfAnyWindow(target) ||
        !target.closest('[data-testid="composer-editor"]') ||
        target.closest("textarea, input, button")
      )
        return;
      const detect = getDesktopSuperwhisperBridge()?.detectRecording;
      if (!detect || readForm()?.contains(target) !== true) return;
      const held = checking || readCapture().active;
      if (event.repeat && !held) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!held) void check(detect, () => replayEnter(target, event));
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
      const form = readForm();
      if (!form || readCapture().active) return;
      // With nothing focused, the pane clicked last is the one being read.
      const unfocused = target === view.document.body || target === view.document.documentElement;
      const owner = unfocused && lastPressed?.isConnected ? lastPressed : target;
      if (owner.closest(PANE_SELECTOR) !== form.closest(PANE_SELECTOR)) return;
      void check(detect);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 0 && isElementOfAnyWindow(event.target)) lastPressed = event.target;
    };

    view.addEventListener("keydown", onEditorKeyDown, { capture: true, signal });
    view.addEventListener("keydown", onPageKeyDown, { signal });
    view.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
    return () => controller.abort();
  }, [enabled, view]);
}
