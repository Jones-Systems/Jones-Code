import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { supportsUserResponseAnswerNotes } from "@t3tools/contracts/jones/userResponseRequest";
import { isPrivateSignInShown } from "../../jones/previewPrivacy/privateSignInTyping";
import { QuestionProgress } from "../../jones/questionAnswer/QuestionProgress";
import { useQuestionCardNavigation } from "../../jones/questionAnswer/questionNavigation";
import { unansweredQuestionIndexes } from "../../jones/questionAnswer/realAnswers";
import { useCapturedQuestionIds } from "../../jones/superwhisper/questionCaptures";
import { questionSummaryLine } from "../../jones/questionAnswer/questionAnswerCard";
import { QuestionAnswerFooter } from "../../jones/questionAnswer/QuestionAnswerFooter";
import {
  NO_QUESTION_ATTACHMENT_CAPABILITIES,
  type QuestionAnswerAttachmentCapabilities,
} from "../../jones/questionAnswer/questionAnswerCard";
import { markdownFieldsDirection, markdownProseDirection, textDirection } from "~/textDirection";
import {
  Fragment,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../jones/questionAnswer/answerProgress";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Kbd } from "../ui/kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn, isMacPlatform } from "~/lib/utils";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";
import ChatMarkdown from "../ChatMarkdown";
import { useGT } from "gt-react";

interface PendingUserInputPanelProps {
  embedded?: boolean;
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  /** False when the option could not be taken; the panel then neither selects nor advances. */
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onChangeCustomAnswer?: (questionId: string, value: string) => void;
  onPrevious?: () => void;
  onSelectQuestion?: ((index: number) => void) | undefined;
  attachmentCapabilities?: QuestionAnswerAttachmentCapabilities;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  /** False hides the card's own collapse control, for a host that minimizes the whole card. */
  collapsible?: boolean;
  /** False leaves the `1`–`9` option shortcuts to another panel. */
  shortcutsEnabled?: boolean;
  /** Folds each option's preview behind a chevron under its shortcut, instead of always showing it. */
  expandableOptionPreviews?: boolean;
  /** Extra controls in the header row, before the dismiss button. */
  headerActions?: ReactNode;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  embedded = false,
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onChangeCustomAnswer = () => {},
  onPrevious = () => {},
  onSelectQuestion,
  attachmentCapabilities = NO_QUESTION_ATTACHMENT_CAPABILITIES,
  onAdvance,
  onDismiss,
  collapsible = true,
  shortcutsEnabled = true,
  expandableOptionPreviews = false,
  headerActions,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      embedded={embedded}
      prompt={activePrompt}
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onChangeCustomAnswer={onChangeCustomAnswer}
      onPrevious={onPrevious}
      onSelectQuestion={onSelectQuestion}
      attachmentCapabilities={attachmentCapabilities}
      onAdvance={onAdvance}
      onDismiss={onDismiss}
      collapsible={collapsible}
      shortcutsEnabled={shortcutsEnabled}
      expandableOptionPreviews={expandableOptionPreviews}
      headerActions={headerActions}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  embedded,
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onChangeCustomAnswer,
  onPrevious,
  onSelectQuestion,
  attachmentCapabilities = NO_QUESTION_ATTACHMENT_CAPABILITIES,
  onAdvance,
  onDismiss,
  collapsible,
  shortcutsEnabled,
  expandableOptionPreviews,
  headerActions,
}: {
  embedded: boolean;
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => boolean;
  onChangeCustomAnswer: (questionId: string, value: string) => void;
  onPrevious: () => void;
  onSelectQuestion?: ((index: number) => void) | undefined;
  attachmentCapabilities?: QuestionAnswerAttachmentCapabilities;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  collapsible: boolean;
  shortcutsEnabled: boolean;
  expandableOptionPreviews: boolean;
  headerActions: ReactNode;
}) {
  const gt = useGT();
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // Keep question identity stable for its shortcut listener.
  const notes = supportsUserResponseAnswerNotes(prompt.responseCapability);
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex, {
    notes,
  });
  const capturedQuestionIds = useCapturedQuestionIds(threadRef, prompt.requestId);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      (!customAnswerActive || (notes && !activeQuestion.multiSelect)) &&
      progress.selectedOptionValues.includes(option.value ?? option.label),
  );
  const isCollapsed =
    collapsible && collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;
  // Option previews the user unfolded, by question and option.
  const [expandedPreviews, setExpandedPreviews] = useState<ReadonlySet<string>>(() => new Set());

  // The panel's own window: a thread pop-out has its own keys and focus.
  const ownerDocument = useOwnerWindow().document;
  // The options group is named by its question text.
  const questionTextId = useId();

  const cardRef = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  // An answer can bring the next question's options, which replace the focused one.
  const refocusFromQuestionIdRef = useRef<string | null>(null);
  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (responseDisabled) return;
    refocusFromQuestionIdRef.current =
      !activeQuestion?.multiSelect &&
      optionsRef.current?.contains(ownerDocument.activeElement) === true
        ? questionId
        : null;
    onToggleOption(questionId, optionValue);
  };
  // Runs when the active question changes: keyboard focus follows the answer onto the next question's options.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Moves DOM focus onto the options that replaced the answered ones; it sets no state.
  useEffect(() => {
    const previousQuestionId = refocusFromQuestionIdRef.current;
    if (previousQuestionId === null || activeQuestion?.id === previousQuestionId) return;
    refocusFromQuestionIdRef.current = null;
    const options = optionsRef.current;
    const active = ownerDocument.activeElement;
    if (
      !options ||
      (active !== null && active !== ownerDocument.body && active !== cardRef.current)
    ) {
      return;
    }
    (
      options.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      options.querySelector<HTMLElement>("button")
    )?.focus();
  }, [activeQuestion?.id, ownerDocument]);

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);
  const navigation = useQuestionCardNavigation({
    cardRef,
    threadRef,
    activeQuestionId: activeQuestion?.id ?? null,
    questionIndex: progress.questionIndex,
    questionCount: prompt.questions.length,
    optionCount: activeQuestion?.options.length ?? 0,
    disabled: disabled || isResponding,
    isCollapsed,
    backgroundThread,
    onSelectQuestion: onSelectQuestion
      ? (index) => {
          setCollapsedQuestionId(null);
          onSelectQuestion(index);
        }
      : undefined,
  });
  // A new question starts at the top, not at the previous question's scroll offset. The card
  // stays mounted so keyboard focus survives question navigation.
  const activeQuestionId = activeQuestion?.id ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the DOM scroll offset when the active question changes
  useEffect(() => {
    if (activeQuestionId === null) return;
    const viewports = cardRef.current?.querySelectorAll<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    for (const viewport of viewports ?? []) viewport.scrollTop = 0;
  }, [activeQuestionId]);

  const shortcutOptionCount =
    activeQuestion &&
    !embedded &&
    !responseDisabled &&
    !isCollapsed &&
    !backgroundThread &&
    shortcutsEnabled
      ? Math.min(activeQuestion.options.length, 9)
      : 0;
  const answerBoxFocused = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => isComposerEditorElement(ownerDocument.activeElement),
  );
  const shortcutBadgePrefix =
    shortcutOptionCount > 0 && answerBoxFocused
      ? isMacPlatform(navigator.platform)
        ? "⌥"
        : "Alt+"
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || shortcutOptionCount === 0) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      // Focus starts in the answer box, where a bare digit types, so a modifier selects there.
      let digit: number;
      if (isComposerEditorElement(target)) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (isPrivateSignInShown(ownerDocument)) return;
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (isEditableFocused(target)) return;
        if (
          isElementOfAnyWindow(target) &&
          target.closest(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
          )
        ) {
          return;
        }
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      if (ownerDocument.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return;
      event.preventDefault();
      if (event.repeat) return;
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, shortcutOptionCount, ownerDocument]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownFieldsDirection(
    prompt.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  const dismissLabel = gt`Dismiss question without answering`;

  // Keep choices visible beside a long prompt. With only a written answer, scroll
  // the whole card so the header and editor still fit at large text sizes.
  const splitScroll = activeQuestion.options.length > 0;
  const CardScroll = splitScroll ? Fragment : ComposerBanner.Scroll;
  const ScrollGroup = splitScroll ? ComposerBanner.ScrollGroup : Fragment;
  const SectionScroll = splitScroll ? ComposerBanner.Scroll : "div";

  return (
    <div
      ref={cardRef}
      {...navigation.cardProps}
      role="group"
      aria-label={questionSummaryLine(activeQuestion.question)}
    >
      <CardScroll>
        <Collapsible
          dir={promptDirection}
          open={!isCollapsed}
          data-pending-user-input-options={
            shortcutOptionCount > 0 ? shortcutOptionCount : undefined
          }
          onOpenChange={(open) => {
            setCollapsedQuestionId(open ? null : activeQuestion.id);
          }}
        >
          <ComposerBanner.Row className="flex flex-wrap items-center gap-2 px-4 pt-1.5 @max-[18rem]:px-2">
            <CollapsibleTrigger
              render={<button type="button" />}
              disabled={!collapsible}
              title={
                isCollapsed
                  ? gt`Show the question and its options`
                  : gt`Hide the question and its options`
              }
              data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
              className="flex min-w-0 flex-1 basis-32 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ComposerBanner.Content>
                <span
                  className="min-w-0 truncate text-muted-foreground"
                  dir={textDirection(activeQuestion.header)}
                >
                  {activeQuestion.header}
                </span>
                {isCollapsed ? (
                  <>
                    <ComposerBanner.Separator />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate text-secondary-label",
                        questionTextAlign,
                      )}
                      dir={markdownProseDirection(activeQuestion.question)}
                    >
                      {questionSummaryLine(activeQuestion.question)}
                    </span>
                  </>
                ) : null}
              </ComposerBanner.Content>
              {collapsible ? <ComposerBanner.ToggleIcon expanded={!isCollapsed} /> : null}
            </CollapsibleTrigger>
            <QuestionProgress
              index={progress.questionIndex}
              answered={progress.answeredByIndex}
              covered={capturedQuestionIds}
              questionIds={prompt.questions.map((question) => question.id)}
              disabled={disabled || isResponding}
              onSelect={
                onSelectQuestion
                  ? (index) => {
                      navigation.retainCardFocusAfterClick();
                      setCollapsedQuestionId(null);
                      onSelectQuestion(index);
                    }
                  : undefined
              }
            />
            {headerActions}
            {prompt.dismissible ? (
              <ComposerBanner.Dismiss
                aria-label={dismissLabel}
                title={dismissLabel}
                disabled={disabled || isResponding}
                data-pending-user-input-dismiss
                onClick={() => {
                  if (!disabled && !isResponding) onDismiss(prompt.requestId);
                }}
              />
            ) : null}
          </ComposerBanner.Row>
          <CollapsiblePanel>
            <ScrollGroup>
              {/* The options get their room first. A longer question shrinks to this height, at most half of the group, and scrolls; `basis-[content]` keeps a shorter one at its own. */}
              <div
                className={
                  splitScroll
                    ? "flex h-[min(5rem,20dvh)] shrink-999 basis-[content] flex-col"
                    : undefined
                }
              >
                <SectionScroll className="flex flex-col">
                  <ComposerBanner.Body
                    id={questionTextId}
                    className="ps-6 pe-4 wrap-anywhere sm:ps-5.5"
                  >
                    <ChatMarkdown
                      text={activeQuestion.question}
                      cwd={cwd}
                      threadRef={threadRef}
                      lineBreaks
                      className={cn("pt-0.5 text-foreground/85", questionTextAlign)}
                    />
                  </ComposerBanner.Body>
                </SectionScroll>
              </div>
              <SectionScroll className="flex flex-col">
                <ComposerBanner.Body className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
                  {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the dismiss button. */}
                  <div
                    ref={optionsRef}
                    role="group"
                    aria-labelledby={questionTextId}
                    className="-ms-2 mt-1.5 sm:-ms-1.5"
                  >
                    {activeQuestion.options.map((option, index) => {
                      const optionValue = option.value ?? option.label;
                      const isSelected = draftSelectedOptions?.[index] === true;
                      const foldedPreview = expandableOptionPreviews && Boolean(option.preview);
                      const previewKey = `${activeQuestion.id}:${optionValue}`;
                      const previewOpen = foldedPreview && expandedPreviews.has(previewKey);
                      const className = cn(
                        questionTextAlign,
                        "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
                        foldedPreview && "pb-6",
                        isSelected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                        (disabled || isResponding) && "opacity-50 cursor-not-allowed",
                        !disabled && !isResponding && "cursor-pointer",
                      );
                      // The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line.
                      const content = (
                        <>
                          <span className="pointer-events-none flex h-5 shrink-0 items-center">
                            {activeQuestion.multiSelect ? (
                              <CheckboxMark checked={isSelected} />
                            ) : (
                              <OptionRadio checked={isSelected} />
                            )}
                          </span>
                          <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                            <span className="text-sm font-medium" dir={textDirection(option.label)}>
                              {option.label}
                            </span>
                            {option.description && option.description !== option.label ? (
                              <span
                                className="text-secondary-label text-2xs"
                                dir={textDirection(option.description)}
                              >
                                {option.description}
                              </span>
                            ) : null}
                          </div>
                          {/* Not `shortcutOptionCount`: it also drops to 0 while responding or under Settings, which would rewrap the rows. */}
                          {index < 9 && !embedded ? (
                            <span className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
                              <Kbd>{`${shortcutBadgePrefix}${index + 1}`}</Kbd>
                            </span>
                          ) : null}
                        </>
                      );
                      return (
                        <div
                          key={`${activeQuestion.id}:${optionValue}`}
                          className={foldedPreview ? "relative" : undefined}
                        >
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            disabled={responseDisabled}
                            onClick={() => {
                              navigation.retainCardFocusAfterClick();
                              handleOptionSelection(activeQuestion.id, optionValue);
                            }}
                            className={className}
                          >
                            {content}
                          </button>
                          {foldedPreview ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    aria-expanded={previewOpen}
                                    aria-label={
                                      previewOpen
                                        ? gt`Hide option details`
                                        : gt`Show option details`
                                    }
                                    data-option-preview-toggle
                                    // The shortcut key ends flush with the row and grows only leftward
                                    // for a modifier prefix, so a key-wide end slot keeps the chevron under its digit.
                                    className="absolute end-0 bottom-1 flex size-5 items-center justify-center rounded text-muted-foreground/70 outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25"
                                    onClick={() => {
                                      setExpandedPreviews((existing) => {
                                        const next = new Set(existing);
                                        if (next.has(previewKey)) next.delete(previewKey);
                                        else next.add(previewKey);
                                        return next;
                                      });
                                    }}
                                  />
                                }
                              >
                                {previewOpen ? (
                                  <ChevronUpIcon aria-hidden className="size-3.5" />
                                ) : (
                                  <ChevronDownIcon aria-hidden className="size-3.5" />
                                )}
                              </TooltipTrigger>
                              <TooltipPopup>
                                {previewOpen ? gt`Hide option details` : gt`Show option details`}
                              </TooltipPopup>
                            </Tooltip>
                          ) : null}
                          {option.preview && (!foldedPreview || previewOpen) ? (
                            <ChatMarkdown
                              text={option.preview}
                              cwd={cwd}
                              threadRef={threadRef}
                              lineBreaks
                              className="ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8"
                            />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </ComposerBanner.Body>
                <QuestionAnswerFooter
                  prompt={prompt}
                  progress={progress}
                  threadRef={threadRef}
                  disabled={disabled}
                  isResponding={isResponding}
                  capabilities={attachmentCapabilities}
                  unanswered={unansweredQuestionIndexes(prompt, answers)}
                  onChangeCustomAnswer={onChangeCustomAnswer}
                  onPrevious={onPrevious}
                  onAdvance={onAdvance}
                />
              </SectionScroll>
            </ScrollGroup>
          </CollapsiblePanel>
        </Collapsible>
      </CardScroll>
    </div>
  );
});

// Drawn with ui/radio-group's look instead of using its Radio: Radio only checks inside a
// RadioGroup, whose arrow keys would select an answer while navigating the card.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

function isComposerEditorElement(target: EventTarget | null): boolean {
  return (
    isElementOfAnyWindow(target) &&
    !isInSideChatPane(target) &&
    target.closest('[data-testid="composer-editor"]') !== null
  );
}

function subscribeToDocumentFocus(doc: Document, onChange: () => void) {
  doc.addEventListener("focusin", onChange);
  doc.addEventListener("focusout", onChange);
  return () => {
    doc.removeEventListener("focusin", onChange);
    doc.removeEventListener("focusout", onChange);
  };
}

// Option+digit, plus Control+digit on macOS; the digit comes from event.code. Numpad is excluded
// (Alt+numpad enters character codes on Windows). On macOS, Option+digit that types printable
// ASCII (UK `#`, German `[`) keeps typing; AZERTY Alt+Digit1 reports `&` off macOS and still picks.
function answerBoxShortcutDigit(event: globalThis.KeyboardEvent): number {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const isMac = isMacPlatform(navigator.platform);
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}
