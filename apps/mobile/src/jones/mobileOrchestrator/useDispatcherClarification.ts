import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentThread } from "../../state/threads";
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

export type ClarificationReplyStatus = "saving" | "failed" | "too-long";

export function useDispatcherClarification(target: ScopedThreadRef | null, mounted: boolean) {
  const targetKey = target ? scopedThreadKey(target.environmentId, target.threadId) : null;
  const [selected, setSelected] = useState<{
    readonly targetKey: string;
    readonly request: DispatcherClarification;
    readonly returningFromDispatcher: boolean;
  } | null>(null);
  const [submission, setSubmission] = useState<{
    key: string;
    status: ClarificationReplyStatus;
  } | null>(null);
  const inFlight = useRef(false);
  const preferences = useAtomValue(mobilePreferencesAtom);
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
  const resolvedInDispatcher =
    scopedSelection?.returningFromDispatcher &&
    projection?.runtimeRequests.some(
      (request) => request.id === scopedSelection.request.requestId && request.status !== "pending",
    );
  if (resolvedInDispatcher) setSelected(null);
  const active = mounted && !resolvedInDispatcher ? (scopedSelection?.request ?? null) : null;
  const pending = dispatcherClarifications(projection).filter(
    (request) => !replies.some((reply) => reply.requestId === request.requestId),
  );
  const draftKey = target && active ? clarificationDraftKey(target, active.requestId) : null;

  function begin(request: DispatcherClarification) {
    if (targetKey) setSelected({ targetKey, request, returningFromDispatcher: false });
  }

  function submit() {
    if (!target || !active?.questionId || !draftKey || inFlight.current) return;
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
    suspendForDispatcher: () =>
      setSelected((current) => current && { ...current, returningFromDispatcher: true }),
    close: () => setSelected(null),
  };
}
