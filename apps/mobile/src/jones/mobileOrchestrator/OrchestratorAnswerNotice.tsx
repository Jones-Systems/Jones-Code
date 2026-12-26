import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { use, useMemo, useState } from "react";
import { Keyboard, Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useThreadShell } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { OrchestratorDraftSwitchContext } from "./draftSwitchContext";
import { ANSWER_REPLY_EXCERPT_LIMIT, type AnswerReply } from "./draft";
import { OrchestratorMessageSheet } from "./OrchestratorMessageSheet";
import { RequestCardHeading, requestAccentRail } from "./RequestCardHeading";
import { resolveRequestIdentity } from "./requestIdentity";

import { DismissibleOrchestratorNotice } from "./DismissibleOrchestratorNotice";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { confirmedDestinations, useRoutingOutcomes } from "./DispatcherReceipt";
import { recentOrchestratorReceipt } from "./receipts";

export function OrchestratorAnswerNotice(props: {
  readonly answer: AnswerNotice;
  readonly onDismiss: () => void;
  readonly onReply: (reply: AnswerReply) => void;
  readonly replyEnabled: boolean;
  readonly composerVisible?: boolean;
  readonly canReadOriginal: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [pendingReply, setPendingReply] = useState<AnswerReply | null>(null);
  const afterEditorFlush = use(OrchestratorDraftSwitchContext);
  const { answer, canReadOriginal, onDismiss } = props;
  const dispatcher = {
    environmentId: EnvironmentId.make(answer.environmentId),
    threadId: ThreadId.make(answer.threadId),
  };
  const origin = answer.direct ? undefined : answer.origin;
  const dispatcherShell = useThreadShell(dispatcher);
  const originShell = useThreadShell(origin ?? null);
  const detail = useEnvironmentThread(
    canReadOriginal ? dispatcher.environmentId : null,
    canReadOriginal ? dispatcher.threadId : null,
  );
  const projection = Option.isSome(detail.data) ? detail.data.value : undefined;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const recoveries = AsyncResult.isSuccess(preferences)
    ? preferences.value.mobileDispatcherRecoveries
    : undefined;
  const projectionThreadId = projection?.thread.id;
  const projectionMessages = projection?.messages;
  const threadError = detail.error?._tag;
  const missingOrSameProjection =
    projectionThreadId === undefined || projectionThreadId === dispatcher.threadId;
  const authorized =
    canReadOriginal &&
    missingOrSameProjection &&
    detail.status !== "deleted" &&
    threadError !== "Some";
  const identity = resolveRequestIdentity(
    answer,
    authorized && (projectionThreadId || dispatcherShell)
      ? { ...dispatcher, messages: projectionMessages, recoveries }
      : undefined,
    m,
  );
  const openThread = useOpenThreadLink(dispatcher.environmentId);
  const receipt = useMemo(
    () =>
      authorized && projectionThreadId === dispatcher.threadId
        ? recentOrchestratorReceipt(
            dispatcher.environmentId,
            projection,
            null,
            "request",
            answer.requestId,
          )
        : null,
    [
      authorized,
      projectionThreadId,
      dispatcher.environmentId,
      dispatcher.threadId,
      projection,
      answer.requestId,
    ],
  );
  const routing = useRoutingOutcomes(dispatcher.environmentId, answer.requestId, receipt?.entries);
  const retained = recoveries?.findLast(
    (record) =>
      record.environmentId === dispatcher.environmentId &&
      record.threadId === dispatcher.threadId &&
      record.routingRequestId === answer.requestId,
  );
  const destinations = confirmedDestinations(routing, [
    ...(origin ? [{ environmentId: origin.environmentId, threadId: origin.threadId }] : []),
    ...(authorized && !retained?.dismissed ? (retained?.destinations ?? []) : []),
  ]);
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
      <DismissibleOrchestratorNotice
        noticeKey={`orchestrator-answer:${answerNoticeKey(answer)}`}
        title={title}
        dismissLabel={dismissLabel}
        onDismiss={onDismiss}
        card
        accentRail={requestAccentRail(identity)}
      >
        {(closeSwipe) => (
          <View className="min-w-0 flex-1">
            <Pressable
              accessibilityRole="button"
              accessibilityHint={gt`Open the full answer`}
              className="min-h-11 min-w-0 gap-1"
              onPress={() => {
                closeSwipe();
                openAnswer();
              }}
            >
              <RequestCardHeading
                identity={identity}
                status={verifiedTitle ? gt`Answer · ${{ title: verifiedTitle }}` : title}
              />
              {excerpt ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {excerpt}
                </Text>
              ) : null}
            </Pressable>
            {destinations.map((target, index) => (
              <Button
                key={JSON.stringify([target.environmentId, target.threadId])}
                label={
                  destinations.length === 1
                    ? gt`Open Thread`
                    : gt`Open Thread ${{ number: index + 1 }}`
                }
                size="compact"
                tone="text"
                onPress={() => {
                  closeSwipe();
                  openThread(target);
                }}
              />
            ))}
          </View>
        )}
      </DismissibleOrchestratorNotice>
      {open ? (
        <OrchestratorMessageSheet
          title={title}
          markdown={answer.markdown}
          original={identity}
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
