import { useAtomValue } from "@effect/atom-react";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useRef, useState } from "react";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { clearComposerDraft, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import {
  clarificationReplyInput,
  clarificationReplyKey,
  type ClarificationReply,
} from "./clarificationReply";
import { saveClarificationReply } from "./clarificationReplyStore";
import {
  clarificationDraftKey,
  dispatcherClarifications,
  type DispatcherClarification,
} from "./requestRecovery";
import {
  structuredSubmissionKey,
  structuredSubmissionsAtom,
  submitStructuredClarification,
  type StructuredClarificationAnswers,
} from "./structuredClarification";

export type ClarificationReplyStatus = "saving" | "failed" | "too-long";

export function useDispatcherClarification(target: ScopedThreadRef | null, mounted: boolean) {
  const targetKey = target ? scopedThreadKey(target.environmentId, target.threadId) : null;
  const [selected, setSelected] = useState<{
    readonly targetKey: string;
    readonly request: DispatcherClarification;
  } | null>(null);
  const [submission, setSubmission] = useState<{
    key: string;
    status: ClarificationReplyStatus;
  } | null>(null);
  const inFlight = useRef(false);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const structuredSubmissions = useAtomValue(structuredSubmissionsAtom);
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput);

  const replies = AsyncResult.isSuccess(preferences)
    ? (preferences.value.mobileOrchestratorReplies ?? []).filter(
        (row) => target?.environmentId === row.environmentId && target.threadId === row.threadId,
      )
    : [];
  const observedTarget = mounted ? target : null;
  const detail = useEnvironmentThread(
    observedTarget?.environmentId ?? null,
    observedTarget?.threadId ?? null,
  );
  const projection = Option.getOrUndefined(detail.data);
  const scopedSelection = selected?.targetKey === targetKey ? selected : null;
  const structuredState =
    target && scopedSelection
      ? structuredSubmissions[structuredSubmissionKey(target, scopedSelection.request)]
      : undefined;
  const closed =
    scopedSelection !== null &&
    (structuredState?.status === "accepted" ||
      detail.status === "deleted" ||
      (detail.status === "live" &&
        Option.isNone(detail.error) &&
        projection?.thread.id === target?.threadId &&
        !projection?.runtimeRequests.some(
          (request) =>
            request.id === scopedSelection.request.requestId && request.status === "pending",
        )));
  if (closed) setSelected(null);
  const clarifications = dispatcherClarifications(projection);
  const selection = scopedSelection?.request;
  const active =
    mounted && !closed && selection
      ? (clarifications.find(
          (request) =>
            request.requestId === selection.requestId &&
            request.messageId === selection.messageId &&
            request.routingRequestId === selection.routingRequestId,
        ) ?? selection)
      : null;
  const pending = target
    ? clarifications.filter(
        (request) =>
          structuredSubmissions[structuredSubmissionKey(target, request)]?.status !== "accepted" &&
          !replies.some((reply) => reply.requestId === request.requestId),
      )
    : [];
  const draftKey = target && active ? clarificationDraftKey(target, active.requestId) : null;

  function begin(request: DispatcherClarification) {
    if (targetKey) setSelected({ targetKey, request });
  }

  function submit() {
    if (
      !target ||
      !active?.questionId ||
      !draftKey ||
      inFlight.current ||
      structuredState?.status === "submitting" ||
      (structuredState?.status === "failed" && structuredState.retry)
    )
      return;
    const text = getComposerDraftSnapshot(draftKey).text;
    if (!text.trim()) return;
    const reply: ClarificationReply = {
      ...target,
      requestId: active.requestId,
      questionId: active.questionId,
      originalMessageId: active.messageId,
      routingRequestId: active.routingRequestId,
      text,
      commandId: CommandId.make(makeQueuedMessageMetadata().commandId),
      state: "queued",
    };
    if (replies.some((row) => clarificationReplyKey(row) === clarificationReplyKey(reply))) return;
    if (
      clarificationReplyInput(reply).answers[reply.questionId]!.length >
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      setSubmission({ key: draftKey, status: "too-long" });
      return;
    }
    inFlight.current = true;
    setSubmission({ key: draftKey, status: "saving" });
    void saveClarificationReply(reply).then(
      () => {
        inFlight.current = false;
        setSubmission(null);
        if (getComposerDraftSnapshot(draftKey).text === text) clearComposerDraft(draftKey);
        setSelected((current) =>
          current?.targetKey === targetKey && current.request.requestId === active.requestId
            ? null
            : current,
        );
      },
      () => {
        inFlight.current = false;
        setSubmission({ key: draftKey, status: "failed" });
      },
    );
  }

  return {
    active,
    begin,
    draftKey,
    pending,
    replies,
    status: submission?.key === draftKey ? submission.status : undefined,
    submit,
    structuredSubmitting: structuredState?.status === "submitting",
    structuredError: structuredState?.status === "failed" ? structuredState.error : undefined,
    structuredRetry: structuredState?.status === "failed" && structuredState.retry !== undefined,
    submitStructured: (answers: StructuredClarificationAnswers | null) => {
      if (
        target &&
        active &&
        !inFlight.current &&
        !replies.some((reply) => reply.requestId === active.requestId)
      ) {
        void submitStructuredClarification(target, active, answers, respondToUserInput);
      }
    },
    close: () => setSelected(null),
  };
}
