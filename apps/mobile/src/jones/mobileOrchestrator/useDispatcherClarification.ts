import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useRef, useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { readEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { clearComposerDraft, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import {
  clarificationDraftKey,
  dispatcherClarifications,
  dispatcherContinuation,
  type DispatcherClarification,
} from "./requestRecovery";

export type ClarificationReplyStatus = "sending" | "sent" | "failed" | "unavailable" | "too-long";

export function useDispatcherClarification(target: ScopedThreadRef | null, mounted: boolean) {
  const targetKey = target ? scopedThreadKey(target.environmentId, target.threadId) : null;
  const [selected, setSelected] = useState<{
    readonly targetKey: string;
    readonly request: DispatcherClarification;
    readonly returningFromDispatcher: boolean;
  } | null>(null);
  const [statuses, setStatuses] = useState<ReadonlyMap<string, ClarificationReplyStatus>>(
    () => new Map(),
  );
  const inFlight = useRef(new Set<string>());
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
  const pending = observedTarget
    ? dispatcherClarifications(projection).filter(
        (request) =>
          statuses.get(clarificationDraftKey(observedTarget, request.requestId)) !== "sent",
      )
    : [];
  const draftKey = target && active ? clarificationDraftKey(target, active.requestId) : null;
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, "dispatcher clarification");

  function begin(request: DispatcherClarification) {
    if (targetKey) setSelected({ targetKey, request, returningFromDispatcher: false });
  }

  function recordStatus(key: string, status: ClarificationReplyStatus) {
    setStatuses((previous) => new Map(previous).set(key, status));
  }

  function submit() {
    if (!target || !active?.questionId || !draftKey || inFlight.current.has(draftKey)) return;
    if (statuses.get(draftKey) === "sent") return;
    const text = getComposerDraftSnapshot(draftKey).text;
    if (!text.trim()) return;
    const latest = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
    const current = dispatcherClarifications(Option.getOrUndefined(latest.data)).find(
      (request) => request.requestId === active.requestId,
    );
    if (
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope) ||
      !current ||
      current.questionId !== active.questionId ||
      current.messageId !== active.messageId ||
      current.routingRequestId !== active.routingRequestId
    ) {
      recordStatus(draftKey, "unavailable");
      return;
    }
    const answer = dispatcherContinuation(active, text);
    if (answer.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      recordStatus(draftKey, "too-long");
      return;
    }
    inFlight.current.add(draftKey);
    recordStatus(draftKey, "sending");
    const finish = (status: "sent" | "failed") => {
      inFlight.current.delete(draftKey);
      recordStatus(draftKey, status);
      if (status === "sent") {
        clearComposerDraft(draftKey);
        setSelected((current) =>
          current?.targetKey === targetKey && current.request.requestId === active.requestId
            ? null
            : current,
        );
      }
    };
    void respond({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        requestId: active.requestId,
        answers: { [active.questionId]: answer },
      },
    }).then(
      (result) => finish(result._tag === "Success" ? "sent" : "failed"),
      () => finish("failed"),
    );
  }

  return {
    active,
    begin,
    draftKey,
    pending,
    status: draftKey ? statuses.get(draftKey) : undefined,
    submit,
    suspendForDispatcher: () =>
      setSelected((current) => current && { ...current, returningFromDispatcher: true }),
    close: () => setSelected(null),
  };
}
