import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { readDispatchDeliveryEvidence } from "@t3tools/client-runtime/jones/deliveryEvidence";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { cloudOutboxArchiveFencesAtom } from "../accountRouting/cloudOutboxFence";
import {
  clarificationReplyInput,
  clarificationReplyKey,
  drainClarificationReply,
  type ClarificationRead,
  type ClarificationReply,
} from "./clarificationReply";
import { advanceClarificationReply } from "./clarificationReplyStore";

const deliveryInputs = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return [];
  const environments = get(workspaceConnections.environmentsAtom);
  const fences = get(cloudOutboxArchiveFencesAtom);
  return (preferences.value.mobileOrchestratorReplies ?? []).flatMap<{
    reply: ClarificationReply;
    read: ClarificationRead;
  }>((reply) => {
    if (reply.state !== "queued" && reply.state !== "issued") return [];
    const { environmentId } = reply;
    if (
      fences.has(environmentId) ||
      !environments.some(
        (env) => env.environmentId === environmentId && env.connectionState === "connected",
      ) ||
      !get(serverEnvironment.configValueAtom(environmentId)) ||
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    )
      return [];
    const detail = get(environmentThreadDetails.stateAtom(reply));
    const projection = Option.getOrUndefined(detail.data);
    if (detail.status === "deleted") return [{ reply, read: { state: "deleted" } } as const];
    return detail.status === "live" && Option.isNone(detail.error) && projection
      ? [{ reply, read: { state: "live", projection } } as const]
      : [];
  });
}).pipe(Atom.withLabel("mobile:orchestrator:clarification-delivery"));

/** App-lifetime delivery, independent of the selected dispatcher and of its message queue. */
export function installClarificationReplyDelivery(): () => void {
  let active = true;
  const inFlight = new Set<string>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function drain() {
    if (!active) return;
    const inputs = appAtomRegistry.get(deliveryInputs);
    const ready = new Set(inputs.map(({ reply }) => clarificationReplyKey(reply)));
    for (const [key, timer] of retryTimers) {
      if (ready.has(key)) continue;
      clearTimeout(timer);
      retryTimers.delete(key);
    }
    for (const { reply } of inputs) {
      const key = clarificationReplyKey(reply);
      if (inFlight.has(key) || retryTimers.has(key)) continue;
      inFlight.add(key);
      void drainClarificationReply(reply, {
        read: () =>
          active
            ? (appAtomRegistry
                .get(deliveryInputs)
                .find((row) => clarificationReplyKey(row.reply) === key)?.read ?? {
                state: "waiting",
              })
            : { state: "waiting" },
        save: advanceClarificationReply,
        dispatch: async (issued: ClarificationReply) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.respondToUserInput,
            {
              environmentId: issued.environmentId,
              input: clarificationReplyInput(issued),
            },
          );
          if (AsyncResult.isSuccess(result)) return "accepted";
          if (!AsyncResult.isFailure(result)) return "unknown";
          return readDispatchDeliveryEvidence(Cause.squash(result.cause), {
            commandId: issued.commandId,
            threadId: issued.threadId,
            commandType: "runtime-request.respond",
          }).status;
        },
      })
        .catch(() => "retry" as const)
        .then((result) => {
          inFlight.delete(key);
          if (!active) return;
          if (
            result === "retry" &&
            appAtomRegistry
              .get(deliveryInputs)
              .some((row) => clarificationReplyKey(row.reply) === key)
          ) {
            retryTimers.set(
              key,
              setTimeout(() => {
                retryTimers.delete(key);
                drain();
              }, 4_000),
            );
          }
          drain();
        });
    }
  }

  const unsubscribe = appAtomRegistry.subscribe(deliveryInputs, drain, { immediate: true });
  return () => {
    active = false;
    unsubscribe();
    for (const timer of retryTimers.values()) clearTimeout(timer);
  };
}
