import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { readEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  clearComposerDraft,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import {
  clarificationDraftKey,
  dispatcherClarifications,
  dispatcherContinuation,
  dispatcherFreeTextQuestionId,
  type DispatcherClarification,
} from "./requestRecovery";

export function useDispatcherClarification(target: ScopedThreadRef | null, visible: boolean) {
  const targetKey = target ? scopedThreadKey(target.environmentId, target.threadId) : null;
  const [editing, setEditing] = useState<{
    readonly targetKey: string;
    readonly request: DispatcherClarification;
  } | null>(null);
  const active = editing?.targetKey === targetKey ? editing.request : null;
  const observedTarget = visible ? target : null;
  const detail = useEnvironmentThread(
    observedTarget?.environmentId ?? null,
    observedTarget?.threadId ?? null,
  );
  const pending = dispatcherClarifications(Option.getOrUndefined(detail.data));
  const draftKey = target && active ? clarificationDraftKey(target, active.requestId) : null;
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, "dispatcher clarification");

  function begin(request: DispatcherClarification) {
    if (!target || !targetKey || !request.questionId) return;
    const key = clarificationDraftKey(target, request.requestId);
    if (!getComposerDraftSnapshot(key).text) {
      setComposerDraftText(key, request.text);
      rememberComposerDraftSelection(key, request.text, {
        start: request.text.length,
        end: request.text.length,
      });
    }
    setEditing({ targetKey, request });
  }

  async function submit(text: string) {
    if (!target || !active || !draftKey || !active.questionId) return "unavailable";
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) {
      return "unavailable";
    }
    const current = appAtomRegistry
      .get(environmentThreadDetails.pendingRequestsAtom(target))
      ?.userInputs.find((request) => request.requestId === active.requestId);
    if (!current || dispatcherFreeTextQuestionId(current) !== active.questionId) {
      return "unavailable";
    }
    if (!text.trim() || text.trim() === active.text.trim()) return "unchanged";
    const answer = dispatcherContinuation(active, text);
    if (answer.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return "too-long";
    const result = await respond({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        requestId: active.requestId,
        answers: { [active.questionId]: answer },
      },
    });
    if (result._tag !== "Success") return "failed";
    clearComposerDraft(draftKey);
    setEditing(null);
    return "sent";
  }

  return { active, begin, draftKey, pending, submit, cancel: () => setEditing(null) };
}
