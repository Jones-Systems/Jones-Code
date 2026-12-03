import { useGT } from "gt-react-native";
import { Keyboard, Modal, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { setComposerDraftText, useComposerDraft } from "../../state/use-composer-drafts";
import type { DispatcherClarification } from "./requestRecovery";
import type { ClarificationReplyStatus } from "./useDispatcherClarification";
import { useSheetScrollReturn } from "./useSheetScrollReturn";

export function OrchestratorClarificationSheet(props: {
  readonly request: DispatcherClarification;
  readonly visible: boolean;
  readonly draftKey: string;
  readonly draftsLoaded: boolean;
  readonly replyBlock: string | null;
  readonly status: ClarificationReplyStatus | undefined;
  readonly onSend: () => void;
  readonly onClose: () => void;
  readonly onOpenDispatcher: () => void;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const scroll = useSheetScrollReturn();
  const { text } = useComposerDraft(props.draftKey);
  const { request, status } = props;
  const sending = status === "sending";
  const error =
    status === "failed"
      ? gt("Could not submit the clarification. Your reply is still here.")
      : status === "unavailable"
        ? gt("This question is no longer available here. Open the dispatcher to check it.")
        : status === "too-long"
          ? gt("This reply is too long. Shorten it and try again.")
          : null;
  const replyNotice = error ?? props.replyBlock;

  function close() {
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
            <Button label={gt("Close")} size="compact" onPress={close} />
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
                {request.questions.map((question) => (
                  <View key={question.id} className="gap-2">
                    {request.questions.length > 1 ? (
                      <Text className="font-t3-medium">{question.header}</Text>
                    ) : null}
                    <SelectableMarkdownText
                      markdown={question.question}
                      textStyle={nativeTextStyle}
                    />
                    {question.options.map((option) => (
                      <View key={option.value ?? option.label} className="gap-1">
                        <Text className="font-t3-medium">{option.label}</Text>
                        <Text className="text-foreground-muted">{option.description}</Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
              <View className="gap-3">
                {request.questionId ? (
                  <>
                    <AppTextInput
                      accessibilityLabel={gt("Your reply")}
                      placeholder={gt("Write your reply")}
                      multiline
                      editable={props.draftsLoaded && !sending}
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
                      loading={sending}
                      disabled={
                        sending || !props.draftsLoaded || !!props.replyBlock || !text.trim()
                      }
                      onPress={props.onSend}
                    />
                  </>
                ) : (
                  <Text className="text-foreground-muted">
                    {gt("This request needs to be handled in the dispatcher conversation.")}
                  </Text>
                )}
                <Button
                  label={gt("Open dispatcher")}
                  tone="text"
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
