import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { supportsUserResponseAnswerNotes } from "@t3tools/contracts/jones/userResponseRequest";
import { Notice } from "../../components/ui/Notice";
import { RequestPager } from "../../jones/questionAnswer/RequestPager";
import type { InputRequestPager } from "../../jones/questionAnswer/requestSelection";
import { QuestionProgress } from "../../jones/questionAnswer/QuestionProgress";
import {
  clampQuestionIndex,
  sequentialQuestionProgress,
} from "../../jones/questionAnswer/sequentialQuestions";
import { Button } from "../../components/ui/Button";
import { QuestionAttachments } from "./QuestionAttachments";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { T, useGT, plural, part } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, View, type LayoutChangeEvent } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "./useLiveThreadLinkLabels";
import { serverEnvironment } from "../../state/server";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "../../jones/questionAnswer/answers";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";
import { deriveQuestionTextMaxHeight } from "./pendingUserInputLayout";

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly pager?: InputRequestPager | null;
  readonly maxHeight: DerivedValue<number>;
  readonly collapsed: boolean;
  /** Use within a bounded scrolling request stack instead of an upward iOS overlay. */
  readonly expandedInFlow?: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onStopThread?: () => void;
  readonly cardProgress: SharedValue<number>;
  readonly cardCoverage: SharedValue<number>;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly responseError?: string | undefined;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => number | undefined;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: (requestId: RuntimeRequestId) => Promise<unknown>;
  readonly onDismiss: (requestId: RuntimeRequestId) => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

function QuestionLayout(props: {
  readonly text: ReactNode;
  readonly cardMaxHeight: DerivedValue<number>;
  readonly footerHeight: SharedValue<number>;
  readonly hasNext: boolean;
  readonly children: ReactNode;
}) {
  const { cardMaxHeight, footerHeight, hasNext } = props;
  const answersHeight = useSharedValue(0);
  const textStyle = useAnimatedStyle(() => ({
    maxHeight: deriveQuestionTextMaxHeight({
      cardMaxHeight: cardMaxHeight.value,
      footerHeight: footerHeight.value,
      answersHeight: answersHeight.value,
      hasNext,
    }),
  }));
  return (
    <View className="gap-2 pt-1">
      <Animated.ScrollView
        bounces={false}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        style={[{ flexGrow: 0 }, textStyle]}
      >
        {props.text}
      </Animated.ScrollView>
      <View
        className="gap-2"
        onLayout={(event) => answersHeight.set(event.nativeEvent.layout.height)}
      >
        {props.children}
      </View>
    </View>
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const questionCount = props.pendingUserInput.questions.length;
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !canRespond || isResponding;
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );

  const notes = supportsUserResponseAnswerNotes(props.pendingUserInput.responseCapability);
  const progress = sequentialQuestionProgress(
    props.pendingUserInput.questions,
    props.drafts,
    notes,
  );
  const [position, setPosition] = useState({
    requestId: props.pendingUserInput.requestId,
    index: progress.initialIndex,
  });
  if (position.requestId !== props.pendingUserInput.requestId) {
    setPosition({ requestId: props.pendingUserInput.requestId, index: progress.initialIndex });
  }
  const questionIndex = clampQuestionIndex(
    position.requestId === props.pendingUserInput.requestId
      ? position.index
      : progress.initialIndex,
    questionCount,
  );
  const activeQuestion = props.pendingUserInput.questions[questionIndex];
  const selectQuestion = (index: number) => {
    setPosition({
      requestId: props.pendingUserInput.requestId,
      index: clampQuestionIndex(index, questionCount),
    });
    if (props.collapsed) props.onToggleCollapsed();
  };
  const segments = (
    <QuestionProgress
      index={questionIndex}
      answered={progress.answered}
      questionIds={props.pendingUserInput.questions.map((question) => question.id)}
      disabled={!props.canOperateThread || isResponding}
      onSelect={selectQuestion}
    />
  );
  const isLastQuestion = questionIndex === questionCount - 1;
  const blockedReason =
    isLastQuestion && !progress.complete
      ? `Answer question ${progress.firstUnansweredIndex + 1} to send · ${progress.answeredCount} of ${questionCount} answered`
      : null;

  const { cardCoverage, cardProgress, maxHeight } = props;
  const barHeightRef = useRef(0);
  const cardHeightRef = useRef(0);
  const cardHeight = useSharedValue(0);
  const footerHeight = useSharedValue(0);
  const notifyCoverage = () => {
    // The card resizes with the keyboard every frame, so easing each sample would leave the
    // feed inset and floating controls trailing it.
    cardCoverage.set(Math.max(0, cardHeightRef.current - barHeightRef.current));
  };
  const handleBarLayout = (event: LayoutChangeEvent) => {
    barHeightRef.current = event.nativeEvent.layout.height;
    notifyCoverage();
  };
  const handleCardLayout = (event: LayoutChangeEvent) => {
    cardHeightRef.current = event.nativeEvent.layout.height;
    cardHeight.set(event.nativeEvent.layout.height);
    notifyCoverage();
  };
  const cardAnimatedStyle = useAnimatedStyle(() => {
    const progress = cardProgress.value;
    const travel = Platform.OS === "android" ? cardCoverage.value : cardHeight.value;
    return {
      maxHeight: maxHeight.value,
      opacity:
        Platform.OS === "android"
          ? Math.min(1, (progress * cardHeight.value) / Math.max(1, cardHeight.value - travel))
          : 1,
      transform: [{ translateY: props.expandedInFlow ? 0 : (1 - progress) * travel }],
    };
  });
  // Android hit-tests inside the parent; its height is also the space the card takes below the feed.
  const androidBoundsStyle = useAnimatedStyle(() => ({
    paddingTop: cardCoverage.value * cardProgress.value,
  }));
  const overlayHeightStyle = useAnimatedStyle(() => ({ height: maxHeight.value }));
  const barHeightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));

  const stopButton = (compact: boolean) =>
    props.onStopThread ? (
      <ControlPill
        accessibilityLabel={gt({ context: "verb, stops the thread" })`Stop`}
        icon="stop.fill"
        iconNode={
          compact ? (
            <SymbolView name="stop.fill" size={13} tintColorClassName="accent-danger-foreground" />
          ) : undefined
        }
        variant="danger"
        className={compact ? "bg-transparent" : undefined}
        disabled={!props.canOperateThread}
        onPress={props.onStopThread}
      />
    ) : null;
  const bar = (
    <Animated.View
      onLayout={handleBarLayout}
      style={barHeightStyle}
      pointerEvents={props.collapsed ? "auto" : "none"}
      accessibilityElementsHidden={!props.collapsed}
      importantForAccessibility={props.collapsed ? "auto" : "no-hide-descendants"}
      className="flex-row items-center gap-2 overflow-hidden rounded-full border border-border bg-card-alt py-1.5 pl-4 pr-1.5"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${plural(
          { count: questionCount },
          {
            one: part`Expand user input, ${{ count: questionCount }} question`,
            other: part`Expand user input, ${{ count: questionCount }} questions`,
          },
        )}`}
        onPress={props.onToggleCollapsed}
        className="min-h-[44px] shrink justify-center active:opacity-70"
      >
        <Text
          numberOfLines={1}
          className="min-w-0 shrink font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary"
        >
          <T>User input needed</T>
        </Text>
        <View className="flex-1" />
        <SymbolView
          name="chevron.up"
          size={12}
          tintColorClassName={"accent-icon-subtle"}
          type="monochrome"
        />
      </Pressable>
      {props.pager ? <RequestPager {...props.pager} /> : segments}
      {stopButton(true)}
    </Animated.View>
  );
  const cardHeader = (
    <View className="flex-row items-center gap-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Collapse user input`}
        onPress={props.onToggleCollapsed}
        className="flex-1 flex-row items-start gap-2"
      >
        <View className="flex-1 gap-2.5">
          <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
            <T>User input needed</T>
          </Text>
          {props.pager ? null : (
            <Text className="font-t3-bold text-lg text-foreground">
              <T>Answer one question at a time</T>
            </Text>
          )}
        </View>
        <View className="h-8 w-8 items-center justify-center rounded-full bg-subtle-strong">
          <SymbolView
            name="chevron.down"
            size={13}
            tintColorClassName={"accent-icon-subtle"}
            type="monochrome"
          />
        </View>
      </Pressable>
      {props.pager ? <RequestPager {...props.pager} /> : null}
      {stopButton(false)}
    </View>
  );
  const cardFooter = (
    <>
      {blockedReason ? (
        <Text accessibilityRole="text" className="font-sans text-xs text-foreground-muted">
          {blockedReason}
        </Text>
      ) : null}
      <View className="flex-row items-center gap-2">
        {questionIndex > 0 ? (
          <Button
            label="Back"
            tone="text"
            disabled={isResponding}
            onPress={() => selectQuestion(questionIndex - 1)}
          />
        ) : null}
        <View className="flex-1">
          <Button
            label={isResponding ? "Sending…" : isLastQuestion ? "Send" : "Continue"}
            fullWidth
            tone="primary"
            accessibilityHint={blockedReason ?? ""}
            disabled={
              !props.canOperateThread ||
              responseDisabled ||
              (isLastQuestion ? props.answers === null : !progress.answered[questionIndex])
            }
            onPress={() => {
              if (!props.canOperateThread || responseDisabled) return;
              if (isLastQuestion) {
                if (props.answers !== null) void props.onSubmit(props.pendingUserInput.requestId);
              } else if (progress.answered[questionIndex]) selectQuestion(questionIndex + 1);
            }}
          />
        </View>
      </View>
      {props.pendingUserInput.dismissible ? (
        <Button
          label={gt`Dismiss without answering`}
          tone="text"
          disabled={isResponding}
          onPress={() => void props.onDismiss(props.pendingUserInput.requestId)}
        />
      ) : null}
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-tertiary">
          <T>This connection cannot submit answers.</T>
        </Text>
      ) : null}
    </>
  );
  const card = (
    <Animated.View
      onLayout={handleCardLayout}
      pointerEvents={props.collapsed ? "none" : "auto"}
      accessibilityElementsHidden={props.collapsed}
      importantForAccessibility={props.collapsed ? "no-hide-descendants" : "auto"}
      className="overflow-hidden rounded-[20px] border border-border bg-card-alt"
      style={cardAnimatedStyle}
    >
      <ScrollView
        key={props.pendingUserInput.requestId}
        bounces={false}
        className="min-h-0"
        contentContainerClassName="gap-2.5 p-4"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flexShrink: 1 }}
      >
        {cardHeader}
        {segments}
        {!canRespond ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {props.responseError ? <Notice message={props.responseError} tone="danger" /> : null}
        {(activeQuestion ? [activeQuestion] : []).map((question) => {
          const draft = props.drafts[question.id];
          return (
            <QuestionLayout
              key={question.id}
              cardMaxHeight={maxHeight}
              footerHeight={footerHeight}
              hasNext={!isLastQuestion}
              text={
                <QuestionText
                  markdown={question.question}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  workspaceRoot={props.workspaceRoot}
                  setDirection={setDirection}
                  preserveSoftBreaks
                />
              }
            >
              {question.header.trim() && question.header.trim() !== question.question.trim() ? (
                <Text
                  textRole="footnote"
                  className="font-t3-medium text-foreground-secondary"
                  style={proseDirectionStyle(question.header, setDirection)}
                >
                  {question.header}
                </Text>
              ) : null}
              {question.multiSelect ? (
                <Text textRole="footnote" className="text-foreground-secondary">
                  <T>Select all that apply</T>
                </Text>
              ) : null}
              <ListSection>
                {question.options.map((option, index) => {
                  const optionValue = option.value ?? option.label.trim();
                  const selected = isPendingUserInputOptionSelected(question, draft, optionValue, {
                    notes,
                  });
                  const description =
                    option.description !== option.label ? option.description : undefined;
                  return (
                    <View
                      key={optionValue}
                      className={index > 0 ? "border-t border-border-subtle" : undefined}
                    >
                      <Pressable
                        accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                        accessibilityState={{ checked: selected, disabled: responseDisabled }}
                        disabled={responseDisabled}
                        className={cn(
                          "min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
                          responseDisabled && "opacity-45",
                        )}
                        onPress={() => {
                          const nextIndex = props.onSelectOption(
                            props.pendingUserInput.requestId,
                            question,
                            optionValue,
                          );
                          if (nextIndex !== undefined) selectQuestion(nextIndex);
                        }}
                      >
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text
                            textRole="body"
                            style={proseDirectionStyle(option.label, setDirection)}
                          >
                            {option.label}
                          </Text>
                          {description ? (
                            <Text
                              textRole="footnote"
                              className="text-foreground-secondary"
                              style={proseDirectionStyle(description, setDirection)}
                            >
                              {description}
                            </Text>
                          ) : null}
                        </View>
                        <View
                          accessibilityElementsHidden
                          importantForAccessibility="no-hide-descendants"
                          className="size-6 items-center justify-center"
                        >
                          {selected ? (
                            <SymbolView
                              name="checkmark"
                              size={18}
                              tintColorClassName="accent-primary-text"
                              type="monochrome"
                              weight="semibold"
                            />
                          ) : null}
                        </View>
                      </Pressable>
                      {option.preview ? (
                        <View className="px-4 pb-3">
                          <QuestionText
                            markdown={option.preview}
                            environmentId={props.environmentId}
                            threadId={props.threadId}
                            workspaceRoot={props.workspaceRoot}
                            setDirection={setDirection}
                            preserveSoftBreaks
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </ListSection>
              {question.allowCustomAnswer !== false ? (
                <QuestionAttachments
                  key={`${props.pendingUserInput.requestId}:${question.id}`}
                  requestId={props.pendingUserInput.requestId}
                  question={question}
                  questions={props.pendingUserInput.questions}
                  disabled={responseDisabled}
                  value={draft?.customAnswer ?? ""}
                  onChangeText={(value) =>
                    props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                  }
                  onInputFocusChange={props.onInputFocusChange}
                />
              ) : null}
              {notes ? (
                <>
                  <Text numberOfLines={3} className="font-sans text-xs text-foreground-muted">
                    Sends:{" "}
                    {resolvePendingUserInputAnswer(question, draft, { notes }) ??
                      "Choose or write an answer"}
                  </Text>
                </>
              ) : null}
            </QuestionLayout>
          );
        })}
        <View
          className="gap-2.5"
          onLayout={(event) => footerHeight.set(event.nativeEvent.layout.height)}
        >
          {cardFooter}
        </View>
      </ScrollView>
    </Animated.View>
  );
  if (props.expandedInFlow) return props.collapsed ? bar : card;
  return (
    <Animated.View
      className="relative"
      style={Platform.OS === "android" ? androidBoundsStyle : undefined}
      onLayout={props.onLayout}
    >
      {bar}
      <Animated.View
        pointerEvents={props.collapsed ? "none" : "box-none"}
        className="absolute inset-x-0 bottom-0 justify-end overflow-hidden"
        style={overlayHeightStyle}
      >
        {card}
      </Animated.View>
    </Animated.View>
  );
}
