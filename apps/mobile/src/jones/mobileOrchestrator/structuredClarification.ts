import { readDispatchDeliveryEvidence } from "@t3tools/client-runtime/jones/deliveryEvidence";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  userInputDraftKey,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react-native";

import { m } from "../i18n/currentMessages";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "../questionAnswer/answers";
import { requestActionErrorMessage } from "../questionAnswer/requestActionErrors";
import { dispatcherClarifications, type DispatcherClarification } from "./requestRecovery";

type QuestionOption = ThreadUserInputQuestion["options"][number];

export function clarificationOptionValue(option: QuestionOption): string {
  return option.value ?? option.label.trim();
}

export function structuredClarificationQuestions(
  request: DispatcherClarification,
): readonly ThreadUserInputQuestion[] | null {
  if (request.responseCapability === "not_resumable" || request.questions.length === 0) return null;
  const questions = request.questions.map((question) => ({
    ...question,
    options: question.options.filter(
      (option) =>
        !("isOther" in option && option.isOther === true) &&
        (option.value !== undefined || option.label.trim().length > 0),
    ),
  }));
  return questions.every((question) => question.options.length > 0) ? questions : null;
}

export type StructuredClarificationAnswers = Record<string, string | readonly string[]>;

type StructuredCommandInput = {
  readonly commandId: CommandId;
  readonly threadId: ScopedThreadRef["threadId"];
  readonly requestId: DispatcherClarification["requestId"];
  readonly answers: StructuredClarificationAnswers;
};

type StructuredSubmission =
  | { readonly status: "submitting"; readonly input: StructuredCommandInput }
  | { readonly status: "accepted" }
  | {
      readonly status: "failed";
      readonly error: string;
      readonly retry?: StructuredCommandInput;
    };

export const structuredSubmissionsAtom = Atom.make<Record<string, StructuredSubmission>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:orchestrator:structured-clarification"),
);

onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
  const current = appAtomRegistry.get(structuredSubmissionsAtom);
  const next = pruneResolvedUserInputDrafts(current, environmentId, threadId, pendingRequestIds);
  if (current !== next) appAtomRegistry.set(structuredSubmissionsAtom, next);
});

export function structuredSubmissionKey(target: ScopedThreadRef, request: DispatcherClarification) {
  return userInputDraftKey(target.environmentId, target.threadId, request.requestId);
}

function setSubmission(key: string, state: StructuredSubmission) {
  appAtomRegistry.set(structuredSubmissionsAtom, {
    ...appAtomRegistry.get(structuredSubmissionsAtom),
    [key]: state,
  });
}

function structuredAnswersStillOffered(
  questions: readonly ThreadUserInputQuestion[],
  answers: StructuredClarificationAnswers,
): boolean {
  const drafts: Record<string, PendingUserInputDraftAnswer> = Object.fromEntries(
    Object.entries(answers).map(([id, value]) => [
      id,
      { selectedOptionValues: typeof value === "string" ? [value] : value },
    ]),
  );
  const current = buildPendingUserInputAnswers(questions, drafts);
  const entries = Object.entries(answers);
  return (
    current !== null &&
    entries.length === Object.keys(current).length &&
    entries.every(([id, answer]) =>
      typeof answer === "string"
        ? current[id] === answer
        : Array.isArray(current[id]) && JSON.stringify(current[id]) === JSON.stringify(answer),
    )
  );
}

export async function submitStructuredClarification(
  target: ScopedThreadRef,
  request: DispatcherClarification,
  answers: StructuredClarificationAnswers | null,
  respond: (args: {
    environmentId: ScopedThreadRef["environmentId"];
    input: StructuredCommandInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>,
) {
  const key = structuredSubmissionKey(target, request);
  const prior = appAtomRegistry.get(structuredSubmissionsAtom)[key];
  if (prior?.status === "submitting" || prior?.status === "accepted") return;
  const retry = prior?.retry;
  const payload = retry?.answers ?? answers;
  if (!payload) return;

  const fail = (error: string, retryInput = retry) =>
    setSubmission(key, { status: "failed", error, ...(retryInput ? { retry: retryInput } : {}) });
  const connected = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .some(
      (environment) =>
        environment.environmentId === target.environmentId &&
        environment.connectionState === "connected",
    );
  if (!connected) {
    fail(m(msg("Waiting for connection.")));
    return;
  }
  if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) {
    fail(m(msg("This connection cannot submit answers.")));
    return;
  }

  const detail = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
  const projection =
    detail.status === "live" && Option.isNone(detail.error)
      ? Option.getOrUndefined(detail.data)
      : undefined;
  const live =
    projection?.thread.id === target.threadId
      ? dispatcherClarifications(projection).find(
          (current) => current.requestId === request.requestId,
        )
      : undefined;
  const questions =
    live?.messageId === request.messageId && live.routingRequestId === request.routingRequestId
      ? structuredClarificationQuestions(live)
      : null;
  if (!questions || !structuredAnswersStillOffered(questions, payload)) {
    fail(
      m(
        msg(
          "These clarification choices are no longer available. Open the dispatcher to check the request.",
        ),
      ),
    );
    return;
  }

  const input = retry ?? {
    commandId: CommandId.make(makeQueuedMessageMetadata().commandId),
    threadId: target.threadId,
    requestId: request.requestId,
    answers: payload,
  };
  const submitting: StructuredSubmission = { status: "submitting", input };
  setSubmission(key, submitting);

  try {
    const result = await respond({ environmentId: target.environmentId, input });
    if (appAtomRegistry.get(structuredSubmissionsAtom)[key] !== submitting) return;
    if (result._tag === "Success") {
      setSubmission(key, { status: "accepted" });
      return;
    }
    const error = squashAtomCommandFailure(result);
    const evidence = readDispatchDeliveryEvidence(error, {
      commandId: input.commandId,
      threadId: target.threadId,
      commandType: "runtime-request.respond",
    });
    if (evidence.status === "accepted") {
      setSubmission(key, { status: "accepted" });
    } else if (evidence.status === "rejected") {
      setSubmission(key, {
        status: "failed",
        error: requestActionErrorMessage(error, m(msg("Failed to submit user input."))),
      });
    } else {
      fail(
        requestActionErrorMessage(error, m(msg("Could not confirm the clarification was sent."))),
        input,
      );
    }
  } catch (error) {
    if (appAtomRegistry.get(structuredSubmissionsAtom)[key] === submitting) {
      fail(
        requestActionErrorMessage(error, m(msg("Could not confirm the clarification was sent."))),
        input,
      );
    }
  }
}
