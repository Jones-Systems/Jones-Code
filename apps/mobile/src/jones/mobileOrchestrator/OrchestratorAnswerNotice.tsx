import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useThreadShell } from "../../state/entities";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { ANSWER_REPLY_EXCERPT_LIMIT, type AnswerReply } from "./draft";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";

import { DismissibleOrchestratorNotice } from "./DismissibleOrchestratorNotice";
import { OrchestratorNotification } from "./OrchestratorNotification";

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
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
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
  const title = verifiedTitle || gt`Answer`;
  const excerpt = (answer.excerpt ?? answer.title).slice(0, ANSWER_REPLY_EXCERPT_LIMIT);
  const dismissLabel = gt`Dismiss answer`;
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
  function openAnswer() {
    const show = () => {
      Keyboard.dismiss();
      setOpen(true);
    };
    if (afterEditorFlush) afterEditorFlush(show);
    else show();
  }

  return (
    <>
      <OrchestratorNotification
        notice={{ ...dispatcher, requestId: answer.requestId, kind: "answer" }}
        onOpen={openAnswer}
      />
      <DismissibleOrchestratorNotice
        noticeKey={`orchestrator-answer:${answerNoticeKey(answer)}`}
        title={title}
        dismissLabel={dismissLabel}
        onDismiss={onDismiss}
        card
      >
        {(closeSwipe) => (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={gt`Open the full answer`}
            className="min-w-0 flex-1 gap-1"
            onPress={() => {
              closeSwipe();
              openAnswer();
            }}
          >
            <Text
              accessibilityLiveRegion="polite"
              className="font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {verifiedTitle ? gt`Answer · ${{ title: verifiedTitle }}` : title}
            </Text>
            {excerpt ? (
              <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                {excerpt}
              </Text>
            ) : null}
          </Pressable>
        )}
      </DismissibleOrchestratorNotice>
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
                label={gt`Reply`}
                tone="primary"
                onPress={replyToAnswer}
                disabled={!props.replyEnabled || pendingReply !== null}
              />
            </View>
          }
        />
      ) : null}
    </>
  );
}
