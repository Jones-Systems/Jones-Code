import { useRouter } from "@tanstack/react-router";
import {
  getSuperwhisperTargetKey,
  isSuperwhisperKeyInThread,
  type DesktopSuperwhisperBridge,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { use, useEffect, useEffectEvent, type RefObject } from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import {
  eventPathContainsSelector,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "../../components/chat/composerFocusRedirect";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { armSuperwhisperTarget, type SuperwhisperArmOptions } from "./armSuperwhisperTarget";
import type { ComposerEnterDraft } from "./composerEnterDraft";
import { startComposerEnterPair, watchComposerEnterEdits } from "./composerEnterPair";
import { isFocusFromKeyboard, trackKeyboardFocus } from "./keyboardFocus";
import { pressQuestionCapture, questionCaptureTargets } from "./pressQuestionCapture";
import { showSuperwhisperEnterCue, type SuperwhisperEnterBlock } from "./superwhisperEnterCue";
import {
  getDesktopSuperwhisperBridge,
  resolveSuperwhisperTargetKey,
  useSuperwhisperStore,
  useSuperwhisperSupported,
} from "./superwhisperStore";

type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;
type RecordingCheck = {
  readonly state: "running" | "stopped" | "taken" | "none" | "unknown";
  readonly recordingIdentity?: string | undefined;
};

/** A slower answer counts as unknown, so Enter never appears stuck. */
const CHECK_TIMEOUT_MS = 1_000;
const PANE_SELECTOR = "[data-side-chat-pane]";
const QUESTION_CARD_SELECTOR = "[data-question-answer-card]";
const ANSWER_FIELD_SELECTOR = `${QUESTION_CARD_SELECTOR} textarea`;
const COMPOSER_EDITOR_SELECTOR = '[data-testid="composer-editor"]';
// Shows other threads' questions, so nothing in it stands for the thread being read.
const DOCK_SELECTOR = '[data-slot="attention-dock"]';
const ANSWER_OPTION_SELECTOR = `${QUESTION_CARD_SELECTOR} [role="group"] button[aria-pressed]:not([data-question-capture])`;
const roles = (...names: ReadonlyArray<string>) => names.map((name) => `[role="${name}"]`);
// Controls that a plain Enter presses.
const CONTROL_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  ...roles("button", "checkbox", "link", "radio", "switch", "tab"),
].join(",");
// Places that keep Enter whatever is recording.
const ENTER_OWNER_SELECTOR = [
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  "iframe",
  "webview",
  "label",
  "audio[controls]",
  "video[controls]",
  '[data-v2-item-type="secret_request"]',
  ...roles(
    "application",
    "combobox",
    "dialog",
    "grid",
    "listbox",
    "menu",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "separator",
    "slider",
    "tree",
    "treeitem",
  ),
].join(",");

/** Enter presses handed back to the focused element for its ordinary key action. */
const replayed = new WeakSet<Event>();
/** The Enter now held down was taken here, so its repeats must not press what has focus. */
let tookHeldEnter = false;

/** The composer, read at the key press. */
export interface ComposerEnterState {
  /** Dictation or one of the composer's own menus takes Enter. */
  readonly ownsEnter: boolean;
  readonly awaitsApproval: boolean;
  /** Typed text or a send held for attachments. Attachments alone can take a transcript. */
  readonly hasTextOrHeldSend: boolean;
  readonly itemDraft: ComposerEnterDraft | null;
}

/**
 * Where a plain Enter with nothing typed lands. Focus the keyboard did not place is on an `option`,
 * which stands for its question, or on another `control`.
 */
type EnterPlace = "composer" | "answer" | "option" | "control" | "page";

/** What that Enter does while a recording runs. `id` changes with the open thread or question. */
type EnterAction = { readonly itemDraft: ComposerEnterDraft | null } & (
  | {
      readonly kind: "attach";
      readonly id: string;
      readonly captureKey: string;
      readonly attach: (options: SuperwhisperArmOptions) => void;
    }
  /**
   * The recording already goes where this Enter would send it. Once the capture has `taken` one,
   * the one running now can also be the next, which goes nowhere.
   */
  | { readonly kind: "attached"; readonly id: string; readonly taken: boolean }
  | { readonly kind: "blocked"; readonly id: string; readonly block: SuperwhisperEnterBlock }
);

type ComposerEnterPair = ReturnType<typeof startComposerEnterPair>;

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

function hasTakenRecording(key: string): boolean {
  const { armsById, armIdByTargetKey } = useSuperwhisperStore.getState();
  const state = armsById[armIdByTargetKey[key] ?? ""]?.state;
  return state === "bound" || state === "stabilizing" || state === "delivering";
}

/** A capture for the thread's composer or for any of its questions. */
function isThreadCaptureActive(target: SuperwhisperTarget, threadKey: string): boolean {
  if (isCaptureActive(threadKey)) return true;
  if (target.kind !== "thread") return false;
  const { armIdByTargetKey, pendingByTarget } = useSuperwhisperStore.getState();
  return [...Object.keys(armIdByTargetKey), ...Object.keys(pendingByTarget)].some((key) =>
    isSuperwhisperKeyInThread(key, target),
  );
}

/** The capture Enter gave the running recording to, until that capture ends. */
let firstInLine: string | null = null;
useSuperwhisperStore.subscribe(() => {
  if (firstInLine !== null && !isCaptureActive(firstInLine)) firstInLine = null;
});

/** A capture that will take the running recording before a new one can. */
function isCaptureInLine(): boolean {
  return Object.values(useSuperwhisperStore.getState().armsById).some(
    ({ state }) => state === "armed" || state === "bound",
  );
}

/**
 * A capture that holds a recording, or that Enter started for one, already proves it is running.
 * Older desktops report no recording then, and Enter in a second thread would resume it.
 */
function isCaptureRecording(): boolean {
  const { armsById, armIdByTargetKey } = useSuperwhisperStore.getState();
  if (Object.values(armsById).some(({ state }) => state === "bound")) return true;
  if (firstInLine === null) return false;
  const state = armsById[armIdByTargetKey[firstInLine] ?? ""]?.state;
  return state === undefined || state === "armed";
}

/**
 * On a clicked button it also matters that the recording has `stopped`, and whether an earlier
 * capture has `taken` it. Older desktops can tell neither, so theirs keeps `running`.
 */
async function checkRecording(detect: Detect, onControl: boolean): Promise<RecordingCheck> {
  const isLive = isCaptureRecording();
  if (isLive && !onControl) return { state: "running" };
  const fallback: RecordingCheck = { state: isLive ? "running" : "unknown" };
  const timeout = Promise.withResolvers<RecordingCheck>();
  const timer = window.setTimeout(() => timeout.resolve(fallback), CHECK_TIMEOUT_MS);
  try {
    return await Promise.race([
      detect().then<RecordingCheck>(({ available, stopped, taken, recordingIdentity }) => {
        if (!available) return { state: isLive ? "running" : "none" };
        if (onControl && stopped && taken) return { state: "taken" };
        return {
          state: onControl && stopped ? "stopped" : "running",
          recordingIdentity: taken ? undefined : recordingIdentity,
        };
      }),
      timeout.promise,
    ]);
  } catch {
    return fallback;
  } finally {
    window.clearTimeout(timer);
  }
}

/** A popover opened by hovering takes no keys. One opened by a press does. */
function isHoverPopover(layer: Element): boolean {
  if (!layer.matches('[data-slot="popover-popup"]')) return false;
  if (layer.matches("[data-ending-style]")) return true;
  const trigger = layer.ownerDocument.querySelector(
    `[aria-controls="${CSS.escape(layer.id)}"][data-popup-open]`,
  );
  return trigger !== null && !trigger.matches("[data-pressed]");
}

function isLayerOpen(document: Document): boolean {
  return [...document.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)].some(
    (layer) => !isHoverPopover(layer),
  );
}

function replayEnter(target: Element, event: KeyboardEvent, isControl: boolean) {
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
  // Only a real key press activates a native control, so the copy needs the click as well.
  if (target.dispatchEvent(copy) && isControl && target.matches("button, a[href], summary")) {
    (target as HTMLElement).click();
  }
}

interface EnterShortcutProps {
  readonly target: SuperwhisperTarget;
  readonly formRef: RefObject<HTMLFormElement | null>;
  /** The composer cannot take a new message. */
  readonly disabled: boolean;
  readonly readComposer: () => ComposerEnterState;
  readonly submitItems: () => void;
}

// The desktop check is asynchronous, so the form holds Enter until it knows what the key does.
// This also works in narrow windows that leave out the waveform button.
export function SuperwhisperEnterShortcut(props: EnterShortcutProps) {
  const supported = useSuperwhisperSupported();
  // Every Mac is supported. Without a recordings folder there is no recorder to check.
  const installed = useSuperwhisperStore(({ root }) => root?.status !== "missing");
  const hidden = use(HiddenThreadContext);
  return supported && installed && !hidden ? <EnterShortcutListener {...props} /> : null;
}

function EnterShortcutListener({
  target,
  formRef,
  disabled,
  readComposer,
  submitItems,
}: EnterShortcutProps) {
  const view = useOwnerWindow();
  const router = useRouter();

  // The one rule for what Enter does here. Null leaves the key to whatever has focus.
  const readEnter = useEffectEvent((place: EnterPlace): EnterAction | null => {
    const form = formRef.current;
    if (!form || isCommandPaletteOpen(view)) return null;
    // A button is still on screen when a panel covers the whole chat.
    if (
      place !== "control" &&
      (form.closest("[inert]") || !form.checkVisibility({ visibilityProperty: true }))
    )
      return null;
    const composer = readComposer();
    // Dictation and the composer's menus never take Enter from a focused button.
    if (composer.ownsEnter && place !== "option" && place !== "control") return null;
    if (place === "composer" && (composer.hasTextOrHeldSend || disabled)) return null;

    const layerOpen = isLayerOpen(view.document);
    const itemDraft =
      place === "composer" && !composer.awaitsApproval && !layerOpen ? composer.itemDraft : null;
    const threadKey = resolveSuperwhisperTargetKey(target);
    const card = place === "composer" ? null : form.querySelector(QUESTION_CARD_SELECTOR);
    // The card's own button knows the open question, and is absent if that takes no written answer.
    const recorder = card?.querySelector<HTMLButtonElement>("button[data-question-capture]");
    const questionTarget = recorder ? questionCaptureTargets.get(recorder) : undefined;
    const questionRequest = questionTarget && getSuperwhisperTargetKey(questionTarget);
    if (place === "answer" && !questionRequest) return null;

    const key = questionRequest ?? threadKey;
    const blocked = (block: SuperwhisperEnterBlock): EnterAction => ({
      kind: "blocked",
      id: `${threadKey} ${block}`,
      block,
      itemDraft,
    });
    if (place !== "control" && isCaptureActive(key)) {
      return { kind: "attached", id: key, taken: hasTakenRecording(key), itemDraft };
    }
    if (isCaptureActive(key) || isThreadCaptureActive(target, threadKey)) {
      return blocked("attached");
    }
    if (composer.awaitsApproval) return blocked("approval");
    if (layerOpen) return blocked("layer");
    if (place === "control") return blocked("control");
    if (card?.querySelector('[data-pending-user-input-toggle="collapsed"]')) {
      return blocked("minimized");
    }
    if (recorder && !recorder.disabled && questionTarget) {
      return {
        kind: "attach",
        id: `${key} ${questionTarget.questionId}`,
        captureKey: key,
        attach: ({ recordingIdentity }) =>
          pressQuestionCapture(questionTarget, router, recordingIdentity),
        itemDraft,
      };
    }
    if (disabled) return blocked("unavailable");
    if (composer.hasTextOrHeldSend) return blocked("draft");
    return {
      kind: "attach",
      id: threadKey,
      captureKey: threadKey,
      attach: (options) => void armSuperwhisperTarget(target, router, options),
      itemDraft,
    };
  });
  const showCue = useEffectEvent((block: SuperwhisperEnterBlock) =>
    showSuperwhisperEnterCue(block, target),
  );
  const sendItems = useEffectEvent(submitItems);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Enter in the window that shows this composer
  useEffect(() => {
    trackKeyboardFocus(view);
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    let lastPressed: Element | null = null;
    let composerPair: ComposerEnterPair | null = null;
    const sendingItems = new Set<string>();

    const settle = async (
      detect: Detect,
      action: EnterAction,
      read: () => EnterAction | null,
      onNoRecording?: () => void,
      /** For a clicked button: what Enter does beside it, on the page. */
      readBeside?: () => EnterAction | null,
      itemPress?: ComposerEnterPair,
    ) => {
      const isSame = (left: EnterAction, right: EnterAction | null | undefined) =>
        left.kind === right?.kind && left.id === right.id;
      const beside = readBeside?.();
      checking = true;
      const { state: recording, recordingIdentity } = await checkRecording(
        detect,
        readBeside !== undefined,
      );
      checking = false;
      if (itemPress?.cancelled) return;
      let current = signal.aborted ? null : read();
      if (!current || !isSame(current, action)) return;
      if (recording === "stopped") {
        // Too little time is left to click the messages first, so Enter counts as pressed there.
        const now = readBeside?.();
        if (now && isSame(now, beside)) current = now;
      }
      if (recording === "taken" || (recording === "none" && !itemPress)) onNoRecording?.();
      else if (recording === "none" && (current.kind !== "attach" || !current.itemDraft)) return;
      else if (recording === "unknown") showCue("unknown");
      else if (current.kind === "blocked") showCue(current.block);
      else if (current.kind === "attached") showCue("attached");
      else {
        const takesRecording = recording !== "none" && !isCaptureInLine();
        current.attach({ keepCapture: itemPress?.keepCapture, recordingIdentity });
        if (takesRecording) firstInLine = current.captureKey;
      }
    };

    const isInThisPane = (target: Element) =>
      formRef.current !== null &&
      target.closest(PANE_SELECTOR) === formRef.current.closest(PANE_SELECTOR);

    /** With nothing focused, the pane clicked last is the one being read. */
    const isReadingHere = (target: Element) => {
      const { body, documentElement } = view.document;
      const unfocused = target === body || target === documentElement;
      const owner = unfocused && lastPressed?.isConnected ? lastPressed : target;
      return isInThisPane(owner) && !owner.closest(DOCK_SELECTOR);
    };

    const heldPlace = (event: KeyboardEvent, target: Element): EnterPlace | null => {
      if (formRef.current?.contains(target)) {
        if (target.matches(ANSWER_FIELD_SELECTOR)) {
          return (target as HTMLTextAreaElement).value.trim() === "" ? "answer" : null;
        }
        if (target.closest(COMPOSER_EDITOR_SELECTOR) && !target.closest("textarea, input, button"))
          return "composer";
      }
      if (
        !target.matches(CONTROL_SELECTOR) ||
        eventPathContainsSelector(event, ENTER_OWNER_SELECTOR) ||
        !isInThisPane(target)
      )
        return null;
      return formRef.current?.contains(target) && target.matches(ANSWER_OPTION_SELECTOR)
        ? "option"
        : "control";
    };

    const onHeldKeyDown = (event: KeyboardEvent) => {
      if (replayed.has(event)) return;
      const { target } = event;
      if (event.key === "Enter") {
        if (event.repeat && tookHeldEnter) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        tookHeldEnter = false;
      }
      if (!isPlainEnter(event) || event.defaultPrevented || !isElementOfAnyWindow(target)) return;
      const detect = getDesktopSuperwhisperBridge()?.detectRecording;
      const place = detect ? heldPlace(event, target) : null;
      const isControl = place === "control" || place === "option";
      // Read once: a key pressed during the check must not lose this press.
      if (!detect || !place || (isControl && isFocusFromKeyboard())) return;
      // The message box and the answer field ignore repeats themselves.
      if (event.repeat && !isControl) return;
      const read = () => (heldPlace(event, target) === place ? readEnter(place) : null);
      const action = read();
      // Once its question is being recorded, Enter in an answer still moves on to the next one.
      if (!action || (action.kind === "attached" && place === "answer" && !checking)) return;
      tookHeldEnter = true;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;

      const editor = action.itemDraft && target.closest(COMPOSER_EDITOR_SELECTOR);
      let itemPress: ComposerEnterPair | undefined;
      const { itemDraft } = action;
      if (editor && itemDraft) {
        if (sendingItems.has(itemDraft.key)) return;
        if (composerPair?.sendWith(editor, itemDraft)) {
          composerPair = null;
          if (!pendingDraftWork.has(itemDraft.key)) sendItems();
          else {
            sendingItems.add(itemDraft.key);
            const watch = watchComposerEnterEdits(itemDraft);
            // A thread chip is visible before its excerpt is ready for the normal send path.
            void pendingDraftWork.wait(itemDraft.key, signal)?.then(() => {
              sendingItems.delete(itemDraft.key);
              if (
                watch() !== "ready" ||
                signal.aborted ||
                !editor.contains(view.document.activeElement)
              )
                return;
              const current = read()?.itemDraft;
              if (current?.key === itemDraft.key && current.prompt === itemDraft.prompt) {
                sendItems();
              }
            });
          }
          return;
        }
        itemPress = composerPair = startComposerEnterPair(view, editor, itemDraft);
      }

      if (checking) return;
      if (action.kind !== "attached") {
        const press = () => replayEnter(target, event, isControl);
        const readBeside = () => (target.closest(DOCK_SELECTOR) ? null : readEnter("page"));
        void settle(
          detect,
          action,
          read,
          press,
          place === "control" ? readBeside : undefined,
          itemPress,
        );
      } else if (action.taken) void settle(detect, action, read, undefined, undefined, itemPress);
    };

    // Bubbling lets the focused element handle Enter first.
    const onPageKeyDown = (event: KeyboardEvent) => {
      const { target } = event;
      if (checking || event.defaultPrevented || event.repeat || !isPlainEnter(event)) return;
      if (!isElementOfAnyWindow(target) || !isReadingHere(target)) return;
      if (eventPathContainsSelector(event, ENTER_OWNER_SELECTOR)) return;
      if (eventPathContainsSelector(event, CONTROL_SELECTOR)) return;
      if (getTerminalFocusOwner(view.document) !== null) return;
      if (view.document.querySelector('[data-chat-column-maximized-away="true"]')) return;
      const detect = getDesktopSuperwhisperBridge()?.detectRecording;
      if (!detect) return;
      const read = () => readEnter("page");
      const action = read();
      if (!action || (action.kind === "attached" && !action.taken)) return;
      tookHeldEnter = true;
      void settle(detect, action, read);
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Enter") tookHeldEnter = false;
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !isElementOfAnyWindow(event.target)) return;
      lastPressed = event.target;
    };

    const onFocusOut = (event: FocusEvent) => {
      if (!isElementOfAnyWindow(event.target) || !composerPair?.editor.contains(event.target))
        return;
      if (
        isElementOfAnyWindow(event.relatedTarget) &&
        composerPair.editor.contains(event.relatedTarget)
      )
        return;
      composerPair.close();
      composerPair = null;
    };

    view.addEventListener("keydown", onHeldKeyDown, { capture: true, signal });
    view.addEventListener("keydown", onPageKeyDown, { signal });
    view.addEventListener("keyup", onKeyUp, { capture: true, signal });
    view.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
    view.addEventListener("focusout", onFocusOut, { capture: true, signal });
    return () => {
      composerPair?.close();
      controller.abort();
    };
  }, [view, formRef]);

  return null;
}
