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
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { readPreparedThreadTurnDeliveryEvidence } from "@t3tools/client-runtime/jones/deliveryEvidence";
import { markSavedSend } from "./savedSends";
import { pendingSends, type createPendingSendStore } from "./store";

/** Calls `onIssuing` right before the request can leave this device. */
type DispatchPrepared<A, D> = (
  prepared: PreparedThreadTurn,
  onIssuing?: () => void,
) => Promise<AtomCommandResult<A, D>>;

function bindPreparedTurn<A, D>(args: {
  store: ReturnType<typeof createPendingSendStore>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  key: string;
  prepared: PreparedThreadTurn;
  dispatch: DispatchPrepared<A, D>;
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
}) {
  return bindPreparedTurn({ ...args, store: pendingSends });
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
  });
  return send(firstAttempt);
}
