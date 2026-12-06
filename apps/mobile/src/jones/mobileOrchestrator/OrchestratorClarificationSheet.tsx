import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Modal, Pressable, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { setComposerDraftText, useComposerDraft } from "../../state/use-composer-drafts";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../questionAnswer/answers";
import type { DispatcherClarification } from "./requestRecovery";
import {
  clarificationOptionValue,
  structuredClarificationQuestions,
  type StructuredClarificationAnswers,
} from "./structuredClarification";
import type { ClarificationReplyStatus } from "./useDispatcherClarification";
import { useSheetScrollReturn } from "./useSheetScrollReturn";

export function OrchestratorClarificationSheet(props: {
  readonly request: DispatcherClarification;
  readonly visible: boolean;
  readonly draftKey: string;
  readonly draftsLoaded: boolean;
  readonly waitReason: string | null;
  readonly status: ClarificationReplyStatus | undefined;
  readonly onSend: () => void;
  readonly structuredWaitReason: string | null;
  readonly structuredSubmitting: boolean;
  readonly structuredError: string | undefined;
  readonly structuredRetry: boolean;
  readonly onSubmitStructured: (answers: StructuredClarificationAnswers | null) => void;
  readonly onClose: () => void;
  readonly onOpenDispatcher: () => void;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const scroll = useSheetScrollReturn();
  const { text } = useComposerDraft(props.draftKey);
  const { request, status } = props;
  const saving = status === "saving";
  const [selections, setSelections] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const structuredQuestions = structuredClarificationQuestions(request);
  const quickSelect = structuredQuestions?.length === 1 && !structuredQuestions[0]?.multiSelect;
  const structuredDisabled = props.structuredSubmitting || props.structuredWaitReason !== null;
  const structuredNotice = props.structuredError ?? props.structuredWaitReason;
  const structuredAnswers = structuredQuestions
    ? buildPendingUserInputAnswers(structuredQuestions, selections)
    : null;
  const error =
    status === "failed"
      ? gt("Could not save the clarification. Your reply is still here.")
      : status === "too-long"
        ? gt("This reply is too long. Shorten it and try again.")
        : null;
  const replyNotice =
    error ??
    (props.waitReason
      ? gt("Your reply will be saved on this device. {reason}", { reason: props.waitReason })
      : null);

  function close() {
    if (props.structuredSubmitting) return;
    Keyboard.dismiss();
    props.onClose();
  }

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      backdropColor={colors["--color-screen"]}
      onRequestClose={close}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView accessibilityViewIsModal className="flex-1 bg-screen">
          <View className="flex-row items-center justify-between gap-3 px-4 py-3">
            <Text accessibilityRole="header" className="min-w-0 flex-1 text-xl font-t3-semibold">
              {gt("Clarification")}
            </Text>
            <Button
              label={gt("Close")}
              size="compact"
              disabled={props.structuredSubmitting}
              onPress={close}
            />
          </View>
          <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
            <ScreenScrollView
              className="flex-1 bg-screen"
              contentContainerStyle={{ padding: 16, gap: 20 }}
              contentOffset={scroll.contentOffset}
              onScroll={scroll.onScroll}
              scrollEventThrottle={16}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
            >
              <View className="gap-2 rounded-2xl bg-grouped-card p-4">
                <Text accessibilityRole="header" className="font-t3-semibold">
                  {gt("Original message")}
                </Text>
                <Text selectable>{request.text}</Text>
              </View>
              <View className="gap-3">
                <Text accessibilityRole="header" className="font-t3-semibold">
                  {gt("Dispatcher question")}
                </Text>
                {(structuredQuestions ?? request.questions).map((question) => (
                  <View key={question.id} className="gap-2">
                    {structuredQuestions || request.questions.length > 1 ? (
                      <Text className="font-t3-medium">{question.header}</Text>
                    ) : null}
                    <SelectableMarkdownText
                      markdown={question.question}
                      textStyle={nativeTextStyle}
                    />
                    {quickSelect && structuredNotice ? (
                      <Notice
                        message={structuredNotice}
                        tone={props.structuredError ? "danger" : "default"}
                      />
                    ) : null}
                    {question.options.map((option) => {
                      const value = clarificationOptionValue(option);
                      const content = (
                        <>
                          <Text className="font-t3-medium">{option.label}</Text>
                          <Text className="text-foreground-muted">{option.description}</Text>
                        </>
                      );
                      if (!structuredQuestions) {
                        return (
                          <View key={value} className="gap-1">
                            {content}
                          </View>
                        );
                      }
                      const selected = isPendingUserInputOptionSelected(
                        question,
                        selections[question.id],
                        value,
                      );
                      return (
                        <Pressable
                          key={value}
                          accessibilityRole="button"
                          accessibilityLabel={option.label}
                          accessibilityHint={option.description}
                          accessibilityState={{
                            selected,
                            disabled: structuredDisabled || props.structuredRetry,
                          }}
                          disabled={structuredDisabled || props.structuredRetry}
                          className={cn(
                            "min-h-11 gap-1 rounded-xl border p-3 active:opacity-70",
                            selected ? "border-primary bg-secondary" : "border-border bg-card",
                          )}
                          onPress={() => {
                            if (quickSelect) {
                              setSelections({ [question.id]: { selectedOptionValues: [value] } });
                              props.onSubmitStructured({ [question.id]: value });
                            } else {
                              setSelections((current) => ({
                                ...current,
                                [question.id]: togglePendingUserInputOptionSelection(
                                  question,
                                  current[question.id],
                                  value,
                                ),
                              }));
                            }
                          }}
                        >
                          {content}
                        </Pressable>
                      );
                    })}
                  </View>
                ))}
              </View>
              <View className="gap-3">
                {!quickSelect &&
                structuredNotice &&
                (structuredQuestions || props.structuredError) ? (
                  <Notice
                    message={structuredNotice}
                    tone={props.structuredError ? "danger" : "default"}
                  />
                ) : null}
                {request.questionId && !props.structuredRetry ? (
                  <>
                    <AppTextInput
                      accessibilityLabel={gt("Your reply")}
                      placeholder={gt("Write your reply")}
                      multiline
                      editable={props.draftsLoaded && !saving && !props.structuredSubmitting}
                      value={text}
                      onChangeText={(value) => setComposerDraftText(props.draftKey, value)}
                      className="min-h-28"
                      style={{ textAlignVertical: "top" }}
                    />
                    {replyNotice ? (
                      <Notice message={replyNotice} tone={error ? "danger" : "default"} />
                    ) : null}
                    <Button
                      label={gt("Send")}
                      tone="contrast"
                      loading={saving}
                      disabled={
                        saving || props.structuredSubmitting || !props.draftsLoaded || !text.trim()
                      }
                      onPress={props.onSend}
                    />
                  </>
                ) : structuredQuestions || props.structuredRetry ? (
                  <>
                    {props.structuredRetry || !quickSelect ? (
                      <Button
                        label={props.structuredRetry ? gt("Retry") : gt("Send")}
                        tone="contrast"
                        loading={props.structuredSubmitting}
                        disabled={
                          structuredDisabled ||
                          (!props.structuredRetry && structuredAnswers === null)
                        }
                        onPress={() => props.onSubmitStructured(structuredAnswers)}
                      />
                    ) : null}
                  </>
                ) : (
                  <Text className="text-foreground-muted">
                    {gt("This request needs to be handled in the dispatcher conversation.")}
                  </Text>
                )}
                <Button
                  label={gt("Open dispatcher")}
                  tone="text"
                  disabled={props.structuredSubmitting}
                  onPress={() => {
                    scroll.rememberOffset();
                    props.onOpenDispatcher();
                  }}
                />
              </View>
            </ScreenScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
