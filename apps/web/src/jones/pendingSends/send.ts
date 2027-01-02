import type * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  AccountAutoRoutingSessionError,
  type PreparedThreadTurn,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import {
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  decodePreparedThreadTurn,
  encodePreparedThreadTurn,
} from "@t3tools/client-runtime/jones/preparedThreadTurn";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { readPreparedThreadTurnDeliveryEvidence } from "@t3tools/client-runtime/jones/deliveryEvidence";
import { newMessageId, randomUUID } from "~/lib/utils";
import { markSavedSend, preparedMessage, savedChatMessage } from "./savedSends";
import { pendingSends, type DeliveryEvidence, type createPendingSendStore } from "./store";

/** Calls `onIssuing` right before the request can leave this device. */
type DispatchPrepared<A, D> = (
  prepared: PreparedThreadTurn,
  onIssuing?: () => void,
) => Promise<AtomCommandResult<A, D>>;

type SavePrepared = (prepared: PreparedThreadTurn, createdAt: string) => string | null;

/**
 * Whether a confirmed-rejected prepared turn can safely be sent as a fresh attempt without
 * risking duplicate thread creation.
 */
export function canResendRejectedPreparedTurn(
  prepared: PreparedThreadTurn,
  evidence: DeliveryEvidence | undefined,
  issued: boolean,
): boolean {
  if (prepared.method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) return true;
  if (prepared.payload.accountRouting !== undefined) return false;
  if (evidence?.kind === "launch") {
    return evidence.creation.status === "accepted" || evidence.creation.status === "rejected";
  }
  return !issued;
}

/**
 * Builds a deliberate fresh attempt (new commandId and messageId) after a confirmed rejection.
 * When a thread launch created the thread and only its initial message was rejected, targets
 * the proven thread with `message.dispatch` instead of launching again.
 */
export function freshPreparedTurnAfterRejection(
  prepared: PreparedThreadTurn,
  evidence: DeliveryEvidence | undefined,
  issued: boolean,
): PreparedThreadTurn | null {
  if (!canResendRejectedPreparedTurn(prepared, evidence, issued)) return null;
  if (prepared.method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
    const encoded = encodePreparedThreadTurn(prepared) as {
      method: typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
      payload: Record<string, unknown>;
    };
    return decodePreparedThreadTurn({
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      payload: {
        ...encoded.payload,
        commandId: CommandId.make(randomUUID()),
        messageId: newMessageId(),
      },
    });
  }
  const encoded = encodePreparedThreadTurn(prepared) as {
    method: typeof ORCHESTRATION_V2_WS_METHODS.launchThread;
    payload: Record<string, unknown> & {
      creationSource: string;
      runtimeMode: string;
      interactionMode: string;
      modelSelection: unknown;
      initialMessage: Record<string, unknown> & {
        text: string;
        attachments: unknown;
        context?: unknown;
      };
    };
  };
  if (evidence?.kind === "launch" && evidence.creation.status === "accepted") {
    return decodePreparedThreadTurn({
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      payload: {
        type: "message.dispatch",
        commandId: CommandId.make(randomUUID()),
        createdBy: "user",
        creationSource: encoded.payload.creationSource,
        threadId: evidence.creation.threadId,
        messageId: newMessageId(),
        text: encoded.payload.initialMessage.text,
        attachments: encoded.payload.initialMessage.attachments,
        ...(encoded.payload.initialMessage.context !== undefined
          ? { context: encoded.payload.initialMessage.context }
          : {}),
        dispatchMode: { type: "start_immediately" },
        modelSelection: encoded.payload.modelSelection,
        runtimeMode: encoded.payload.runtimeMode,
        interactionMode: encoded.payload.interactionMode,
      },
    });
  }
  return decodePreparedThreadTurn({
    method: ORCHESTRATION_V2_WS_METHODS.launchThread,
    payload: {
      ...encoded.payload,
      commandId: CommandId.make(randomUUID()),
      initialMessage: {
        ...encoded.payload.initialMessage,
        messageId: newMessageId(),
      },
    },
  });
}

function attachRejectedResend<A, D>(args: {
  store: ReturnType<typeof createPendingSendStore>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  key: string;
  prepared: PreparedThreadTurn;
  dispatch: DispatchPrepared<A, D>;
  save?: SavePrepared | undefined;
}) {
  const { store, environmentId, threadId, messageId, key, prepared, dispatch, save } = args;
  const entry = store.get(environmentId, threadId, messageId);
  if (
    !entry ||
    entry.delivery !== "failed" ||
    entry.restored ||
    !canResendRejectedPreparedTurn(prepared, entry.deliveryEvidence, entry.issued)
  ) {
    return;
  }
  let started = false;
  store.resendWith(key, async () => {
    if (started) return;
    const current = store.get(environmentId, threadId, messageId);
    if (!current || current.delivery !== "failed" || current.restored) return;
    const nextPrepared = freshPreparedTurnAfterRejection(
      prepared,
      current.deliveryEvidence,
      current.issued,
    );
    if (!nextPrepared) return;
    started = true;
    const createdAt = new Date().toISOString();
    const { threadId: nextThreadId, messageId: nextMessageId } = preparedMessage(nextPrepared);
    const nextMessage = savedChatMessage({
      version: 1,
      phase: "prepared",
      environmentId,
      createdAt,
      prepared: nextPrepared,
    });
    const nextKey = store.admit(environmentId, nextThreadId, nextMessage);
    if (current.sidebarThread) {
      store.attachThread(environmentId, nextThreadId, current.sidebarThread);
    }
    store.dismiss(current.key);
    if (save) {
      const saved = await settlePromise(async () => save(nextPrepared, createdAt));
      if (saved._tag === "Failure") {
        store.prepared(nextKey, nextPrepared, async () => undefined);
        store.forgetSaved(nextKey);
        store.failBeforeDispatch(environmentId, nextThreadId, nextMessageId);
        attachRejectedResend({
          store,
          environmentId,
          threadId: nextThreadId,
          messageId: nextMessageId,
          key: nextKey,
          prepared: nextPrepared,
          dispatch,
          save,
        });
        return AsyncResult.failure<A, D>(saved.cause);
      }
      if (saved.value) store.savedAs(nextKey, saved.value);
    }
    const nextSend = bindPreparedTurn({
      store,
      environmentId,
      threadId: nextThreadId,
      messageId: nextMessageId,
      key: nextKey,
      prepared: nextPrepared,
      dispatch,
      save,
    });
    return nextSend(true);
  });
}

function bindPreparedTurn<A, D>(args: {
  store: ReturnType<typeof createPendingSendStore>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  key: string;
  prepared: PreparedThreadTurn;
  dispatch: DispatchPrepared<A, D>;
  save?: SavePrepared | undefined;
}) {
  const { store, key, prepared } = args;
  const savedKey = store.get(args.environmentId, args.threadId, args.messageId)?.savedKey;
  const send = async (firstAttempt: boolean) => {
    store.issuing(key);
    const result = await (savedKey
      ? args.dispatch(prepared, () => markSavedSend(savedKey, "issuing"))
      : args.dispatch(prepared));
    if (result._tag === "Success") {
      store.finish(key, "accepted");
    } else {
      const error = squashAtomCommandFailure(result);
      // A session refusing a retry cannot settle an earlier attempt.
      store.finish(
        key,
        firstAttempt && error instanceof AccountAutoRoutingSessionError
          ? "rejected"
          : readPreparedThreadTurnDeliveryEvidence(error, prepared),
      );
      attachRejectedResend(args);
    }
    return result;
  };
  store.prepared(key, prepared, async () => {
    const entry = store.get(args.environmentId, args.threadId, args.messageId);
    if (!entry || entry.inFlight || entry.delivery !== "uncertain") return;
    return send(false);
  });
  return send;
}

export function bindRecoveredPendingTurn<A, D>(args: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  key: string;
  prepared: PreparedThreadTurn;
  dispatch: DispatchPrepared<A, D>;
  save?: SavePrepared | undefined;
}) {
  return bindPreparedTurn({ ...args, store: pendingSends });
}

export function bindRecoveredRejectedTurn<A, D>(args: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  key: string;
  prepared: PreparedThreadTurn;
  dispatch: DispatchPrepared<A, D>;
  save?: SavePrepared | undefined;
  store?: ReturnType<typeof createPendingSendStore>;
}) {
  const store = args.store ?? pendingSends;
  store.prepared(args.key, args.prepared, async () => undefined);
  store.restoreRejected(args.key);
  attachRejectedResend({ ...args, store });
}

export async function sendPendingTurn<A, P, D>(args: {
  environmentId: EnvironmentId;
  input: StartThreadTurnInput;
  prepare: () => Promise<AtomCommandResult<PreparedThreadTurn, P>>;
  dispatch: DispatchPrepared<A, D>;
  /** Saves the whole message and returns its key, or null where nothing can be saved. */
  save?: (prepared: PreparedThreadTurn, createdAt: string) => string | null;
  /** The message no longer depends on its draft. */
  onSaved?: () => Promise<void>;
  beforeDispatch?: (prepared: PreparedThreadTurn) => Promise<void>;
  store?: ReturnType<typeof createPendingSendStore>;
}): Promise<AtomCommandResult<A, P | D>> {
  const { environmentId, input } = args;
  const store = args.store ?? pendingSends;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const key = store.admit(environmentId, input.threadId, {
    id: input.message.messageId,
    role: "user",
    text: input.message.text,
    runId: null,
    createdAt,
    updatedAt: createdAt,
    streaming: false,
    ...(input.dispatchMode === "queue" ? { inputIntent: "queued_turn" as const } : {}),
  });
  const prepared = await args.prepare();
  if (prepared._tag === "Failure") {
    store.finish(key, false);
    return AsyncResult.failure<A, P | D>(prepared.cause);
  }
  const { beforeDispatch, save } = args;
  const notIssued = (cause: Cause.Cause<never>) => {
    store.forgetSaved(key);
    store.failBeforeDispatch(environmentId, input.threadId, input.message.messageId);
    return AsyncResult.failure<A, P | D>(cause);
  };
  if (save) {
    const saved = await settlePromise(async () => save(prepared.value, createdAt));
    if (saved._tag === "Failure") return notIssued(saved.cause);
    if (saved.value) store.savedAs(key, saved.value);
  }
  if (beforeDispatch) {
    const saved = await settlePromise(() => beforeDispatch(prepared.value));
    if (saved._tag === "Failure") return notIssued(saved.cause);
    if (!save) store.retainDurably(key);
  }
  if (args.onSaved) await args.onSaved();
  const firstAttempt = !store.get(environmentId, input.threadId, input.message.messageId)?.issued;
  const send = bindPreparedTurn({
    store,
    environmentId,
    threadId: input.threadId,
    messageId: input.message.messageId,
    key,
    prepared: prepared.value,
    dispatch: args.dispatch,
    save: args.save,
  });
  return send(firstAttempt);
}
