import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { threadShortcutContext } from "../../components/Sidebar.logic";
import { resolveShortcutCommand, threadTraversalDirectionFromCommand } from "../../keybindings";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "../../state/server";

export type QuestionTraversalDirection = "previous" | "next";

const NON_ENGAGING_CARD_CONTROLS =
  "[data-pending-user-input-toggle], [data-pending-user-input-dismiss], [data-slot='attention-popout']";

const OVERLAY_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]';

interface RegisteredQuestionCard {
  readonly getElement: () => HTMLElement | null;
  readonly getThreadRef: () => ScopedThreadRef;
  readonly canTraverse: () => boolean;
  readonly step: (direction: QuestionTraversalDirection) => void;
}

const registeredCards = new Set<RegisteredQuestionCard>();
let windowListenerAttached = false;

function nextQuestionIndexForDirection(
  currentIndex: number,
  questionCount: number,
  direction: QuestionTraversalDirection,
): number | null {
  if (questionCount < 2) return null;
  const clampedCurrent = Math.max(0, Math.min(currentIndex, questionCount - 1));
  return direction === "previous"
    ? Math.max(0, clampedCurrent - 1)
    : Math.min(questionCount - 1, clampedCurrent + 1);
}

function isNonEngagingControl(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest(NON_ENGAGING_CARD_CONTROLS) !== null;
}

function isInsideEngagedCard(card: HTMLElement, node: EventTarget | null): boolean {
  if (!(node instanceof Node) || !card.contains(node)) return false;
  if (isNonEngagingControl(node)) return false;
  if (node instanceof Element) {
    const overlay = node.closest(OVERLAY_SELECTOR);
    if (overlay !== null && !overlay.contains(card)) return false;
  }
  return true;
}

function findFocusedQuestionCard(event: KeyboardEvent): RegisteredQuestionCard | null {
  for (const card of registeredCards) {
    if (!card.canTraverse()) continue;
    const element = card.getElement();
    if (!element || !element.isConnected) continue;
    const target = event.target;
    if (
      isInsideEngagedCard(element, target) ||
      ((target === window || target === document || target === document.body) &&
        isInsideEngagedCard(element, document.activeElement))
    ) {
      return card;
    }
  }
  return null;
}

/**
 * Intercepts thread-traversal shortcuts (`thread.previous` / `thread.next`) while focus is
 * engaged inside a multi-question input card so they step across the card's questions instead
 * of switching threads in the sidebar.
 */
export function tryHandleFocusedQuestionTraversal(
  event: KeyboardEvent,
  direction: QuestionTraversalDirection,
): boolean {
  if (event.defaultPrevented || isCommandPaletteOpen() || isModelPickerOpen()) {
    return false;
  }
  if (isInsideKeybindingCapture(event.target) || blockConfirmationShortcut(event)) {
    return false;
  }
  const card = findFocusedQuestionCard(event);
  if (!card) return false;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) {
    card.step(direction);
  }
  return true;
}

function onWindowCaptureKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || isCommandPaletteOpen() || isModelPickerOpen()) {
    return;
  }
  if (isInsideKeybindingCapture(event.target)) return;
  const card = findFocusedQuestionCard(event);
  if (!card) return;
  const keybindings = appAtomRegistry.get(primaryServerKeybindingsAtom);
  const command = resolveShortcutCommand(event, keybindings, {
    platform: navigator.platform,
    context: threadShortcutContext(card.getThreadRef()),
  });
  const direction = threadTraversalDirectionFromCommand(command);
  if (direction === null) return;
  if (blockConfirmationShortcut(event)) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) {
    card.step(direction);
  }
}

function registerQuestionCard(card: RegisteredQuestionCard): () => void {
  registeredCards.add(card);
  if (!windowListenerAttached && typeof window !== "undefined") {
    window.addEventListener("keydown", onWindowCaptureKeyDown, true);
    windowListenerAttached = true;
  }
  return () => {
    registeredCards.delete(card);
    if (registeredCards.size === 0 && windowListenerAttached && typeof window !== "undefined") {
      window.removeEventListener("keydown", onWindowCaptureKeyDown, true);
      windowListenerAttached = false;
    }
  };
}

export function useQuestionCardNavigation(input: {
  readonly cardRef: RefObject<HTMLDivElement | null>;
  readonly threadRef: ScopedThreadRef;
  readonly activeQuestionId: string | null;
  readonly questionIndex: number;
  readonly questionCount: number;
  readonly optionCount: number;
  readonly disabled: boolean;
  readonly isCollapsed: boolean;
  readonly backgroundThread: boolean;
  readonly onSelectQuestion?: ((index: number) => void) | undefined;
}) {
  const { cardRef } = input;
  const engagedRef = useRef(false);
  const previousQuestionIdRef = useRef<string | null>(input.activeQuestionId);
  const latestRef = useRef(input);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest question state readable from the window capture listener without re-registering
  useLayoutEffect(() => {
    latestRef.current = input;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted question card with the capture-phase traversal coordinator
  useEffect(() => {
    const registration: RegisteredQuestionCard = {
      getElement: () => cardRef.current,
      getThreadRef: () => latestRef.current.threadRef,
      canTraverse: () => {
        const current = latestRef.current;
        return (
          !current.disabled &&
          !current.isCollapsed &&
          !current.backgroundThread &&
          current.questionCount >= 2 &&
          current.onSelectQuestion !== undefined
        );
      },
      step: (direction) => {
        const current = latestRef.current;
        if (!current.onSelectQuestion) return;
        const nextIndex = nextQuestionIndexForDirection(
          current.questionIndex,
          current.questionCount,
          direction,
        );
        if (nextIndex !== null && nextIndex !== current.questionIndex) {
          current.onSelectQuestion(nextIndex);
        }
      },
    };
    return registerQuestionCard(registration);
  }, [cardRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears engagement when the user clicks outside the card, including on non-focusable background text
  useEffect(() => {
    const onWindowPointerDown = (event: PointerEvent) => {
      const card = cardRef.current;
      if (!card || !(event.target instanceof Node) || !card.contains(event.target)) {
        engagedRef.current = false;
      }
    };
    window.addEventListener("pointerdown", onWindowPointerDown, true);
    return () => window.removeEventListener("pointerdown", onWindowPointerDown, true);
  }, [cardRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves card focus when a question transition unmounts or disables the clicked control
  useLayoutEffect(() => {
    if (input.isCollapsed) {
      engagedRef.current = false;
      previousQuestionIdRef.current = input.activeQuestionId;
      return;
    }
    const previousQuestionId = previousQuestionIdRef.current;
    previousQuestionIdRef.current = input.activeQuestionId;
    if (
      previousQuestionId === null ||
      input.activeQuestionId === null ||
      previousQuestionId === input.activeQuestionId
    ) {
      return;
    }
    const card = cardRef.current;
    if (!card || !engagedRef.current) return;
    const active = document.activeElement;
    const activeDisabled = active instanceof Element && active.matches(":disabled");
    if (
      activeDisabled ||
      (!card.contains(active) && (active === null || active === document.body))
    ) {
      card.focus({ preventScroll: true });
    }
  }, [cardRef, input.activeQuestionId, input.isCollapsed]);

  const focusCard = () => {
    engagedRef.current = true;
    cardRef.current?.focus({ preventScroll: true });
  };
  const retainCardFocusAfterClick = () => {
    const card = cardRef.current;
    if (!card) return;
    if (card.contains(document.activeElement)) engagedRef.current = true;
    else focusCard();
  };

  const digitShortcutCount =
    !input.disabled && !input.isCollapsed ? Math.min(9, Math.max(0, input.optionCount)) : 0;
  const ariaKeyShortcuts =
    digitShortcutCount > 0
      ? Array.from({ length: digitShortcutCount }, (_, index) => String(index + 1)).join(" ")
      : undefined;

  return {
    focusCard,
    retainCardFocusAfterClick,
    cardProps: {
      tabIndex: -1,
      "data-pending-user-input-card": "",
      "aria-keyshortcuts": ariaKeyShortcuts,
      className: "outline-none",
      onPointerDownCapture: (event: ReactPointerEvent<HTMLDivElement>) => {
        engagedRef.current = !isNonEngagingControl(event.target);
      },
      onFocusCapture: (event: ReactFocusEvent<HTMLDivElement>) => {
        engagedRef.current = !isNonEngagingControl(event.target);
      },
      onBlurCapture: (event: ReactFocusEvent<HTMLDivElement>) => {
        const card = cardRef.current;
        if (!card) return;
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && card.contains(nextTarget)) {
          if (isNonEngagingControl(nextTarget)) {
            engagedRef.current = false;
          }
          return;
        }
        if (nextTarget instanceof Node) {
          engagedRef.current = false;
        }
      },
    },
  };
}
