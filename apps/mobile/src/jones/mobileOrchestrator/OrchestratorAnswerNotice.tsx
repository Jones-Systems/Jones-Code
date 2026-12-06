import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import { useThreadShell } from "../../state/entities";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { ANSWER_REPLY_EXCERPT_LIMIT, type AnswerReply } from "./draft";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";

const noop = () => {};

export function OrchestratorAnswerNotice(props: {
  readonly answer: AnswerNotice;
  readonly onDismiss: () => void;
  readonly onReply: (reply: AnswerReply) => void;
  readonly replyEnabled: boolean;
  readonly composerVisible?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [pendingReply, setPendingReply] = useState<AnswerReply | null>(null);
  const [width, setWidth] = useState(0);
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  const { colors } = useControlTheme();
  const { answer, onDismiss } = props;
  const dispatcher = {
    environmentId: EnvironmentId.make(answer.environmentId),
    threadId: ThreadId.make(answer.threadId),
  };
  const origin = answer.direct ? undefined : answer.origin;
  const dispatcherShell = useThreadShell(dispatcher);
  const originShell = useThreadShell(origin ?? null);
  const verifiedTitle =
    originShell?.title.trim() ||
    origin?.title.trim() ||
    dispatcherShell?.title.trim() ||
    answer.dispatcherTitle;
  const title = verifiedTitle || gt("Answer");
  const excerpt = (answer.excerpt ?? answer.title).slice(0, ANSWER_REPLY_EXCERPT_LIMIT);
  const dismissLabel = gt("Dismiss answer");
  function finishReply(reply: AnswerReply) {
    setPendingReply(null);
    setOpen(false);
    props.onReply(reply);
  }
  function replyToAnswer() {
    const reply: AnswerReply = {
      ...dispatcher,
      requestId: answer.requestId,
      originTitle: title,
      ...(origin
        ? { origin: { environmentId: origin.environmentId, threadId: origin.threadId } }
        : answer.direct
          ? { origin: dispatcher }
          : {}),
      excerpt,
    };
    // UIKit releases the next editor's keyboard only once the sheet has dismissed.
    if (Platform.OS === "ios") setPendingReply(reply);
    else finishReply(reply);
  }
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <ThreadSwipeable
        threadKey={`orchestrator-answer:${answerNoticeKey(answer)}`}
        threadTitle={title}
        backgroundColor={colors["--color-screen"]}
        fullSwipeWidth={width}
        fullSwipeAction="primary"
        onDelete={noop}
        secondaryAction={null}
        primaryAction={{
          label: gt("Dismiss"),
          accessibilityLabel: dismissLabel,
          icon: "xmark",
          onPress: onDismiss,
        }}
      >
        {(closeSwipe) => (
          <View className="flex-row items-start gap-2 rounded-2xl bg-grouped-card p-3">
            <Pressable
              accessibilityRole="button"
              accessibilityHint={gt("Open the full answer")}
              className="min-w-0 flex-1 gap-1"
              onPress={() => {
                const openSheet = () => {
                  closeSwipe();
                  Keyboard.dismiss();
                  setOpen(true);
                };
                if (afterEditorFlush) afterEditorFlush(openSheet);
                else openSheet();
              }}
            >
              <Text
                accessibilityLiveRegion="polite"
                className="font-t3-medium text-foreground"
                numberOfLines={1}
              >
                {verifiedTitle ? gt("Answer · {title}", { title: verifiedTitle }) : title}
              </Text>
              {excerpt ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {excerpt}
                </Text>
              ) : null}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={dismissLabel}
              hitSlop={10}
              className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
              onPress={onDismiss}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </View>
        )}
      </ThreadSwipeable>
      {open ? (
        <OrchestratorMessageSheet
          title={title}
          markdown={answer.markdown}
          environmentId={dispatcher.environmentId}
          visible={props.composerVisible !== false && pendingReply === null}
          onClose={() => setOpen(false)}
          onDismiss={pendingReply ? () => finishReply(pendingReply) : undefined}
          footer={
            <View className="items-end px-4 py-3">
              <Button
                label={gt("Reply")}
                tone="primary"
                onPress={replyToAnswer}
                disabled={!props.replyEnabled || pendingReply !== null}
              />
            </View>
          }
        />
      ) : null}
    </View>
  );
}
