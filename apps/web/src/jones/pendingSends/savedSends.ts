import { translatableMessage } from "@t3tools/client-runtime/errors";
import { PreparedThreadTurnJson } from "@t3tools/client-runtime/jones/preparedThreadTurn";
import type { PreparedThreadTurn } from "@t3tools/client-runtime/operations";
import { EnvironmentId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import type { ChatMessage } from "../../types";

/**
 * A sent message this device still answers for, until its server confirms it. `prepared` was never
 * issued, so it may be sent after a reload. `issuing` may have arrived, so it is only reconciled
 * or retried under its own id. `rejected` is the last copy of a message its server refused.
 */
const SavedSend = Schema.Struct({
  version: Schema.Literal(1),
  phase: Schema.Literals(["prepared", "issuing", "rejected"]),
  environmentId: EnvironmentId,
  createdAt: Schema.String,
  prepared: PreparedThreadTurnJson,
});
export type SavedSend = typeof SavedSend.Type;
type SavedSendPhase = SavedSend["phase"];

const SavedSendText = Schema.fromJsonString(SavedSend);
const encodeSavedSend = Schema.encodeSync(SavedSendText);
const decodeSavedSend = Schema.decodeUnknownSync(SavedSendText);

// One entry per message, so windows never rewrite each other's sends.
const PREFIX = "jones.pending-send.v1:";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The thread and message inside an exact request, which are the identities a retry must keep. */
export function preparedMessage(prepared: PreparedThreadTurn): {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
} {
  return prepared.method === ORCHESTRATION_V2_WS_METHODS.launchThread
    ? {
        threadId: prepared.payload.threadId,
        messageId: prepared.payload.initialMessage.messageId,
      }
    : { threadId: prepared.payload.threadId, messageId: prepared.payload.messageId };
}

/** The saved message as the chat showed it, with its files and contexts. */
export function savedChatMessage({ prepared, createdAt }: SavedSend): ChatMessage {
  const launch = prepared.method === ORCHESTRATION_V2_WS_METHODS.launchThread;
  const message = launch ? prepared.payload.initialMessage : prepared.payload;
  const mode = launch ? undefined : prepared.payload.dispatchMode.type;
  const steer =
    mode === "steer_active" ||
    ("deliveryIntent" in prepared.payload && prepared.payload.deliveryIntent === "steer");
  return {
    id: preparedMessage(prepared).messageId,
    role: "user",
    text: message.text,
    ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
    ...(message.context ? { context: message.context } : {}),
    ...(mode === "queue_after_active"
      ? { inputIntent: "queued_turn" as const }
      : steer
        ? { inputIntent: "steer" as const }
        : {}),
    createdAt,
    updatedAt: createdAt,
    runId: null,
    streaming: false,
  };
}

const keyOf = (environmentId: EnvironmentId, messageId: MessageId) =>
  `${PREFIX}${JSON.stringify([environmentId, messageId])}`;

// The window that answers for a message holds its lock, so a second window leaves it alone.
const releases = new Map<string, () => void>();

/** Runs `onHeld` once no other window has the message, then keeps it until it is forgotten. */
function hold(key: string, onHeld?: () => void) {
  const locks = globalThis.navigator?.locks;
  if (!locks) {
    onHeld?.();
    return;
  }
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A message this window sends can be confirmed before its lock is granted.
  if (!onHeld) releases.set(key, release);
  void locks
    .request(key, () => {
      if (onHeld) {
        releases.set(key, release);
        onHeld();
      }
      return storage()?.getItem(key) == null ? undefined : released;
    })
    .catch(() => undefined);
}

/**
 * Saves the whole message before its draft is let go. Returns its key, or null where nothing can
 * outlive the window. Throws when the message does not fit, and the caller must then not send it.
 */
export function saveSend(
  environmentId: EnvironmentId,
  createdAt: string,
  prepared: PreparedThreadTurn,
): string | null {
  const store = storage();
  if (!store) return null;
  const key = keyOf(environmentId, preparedMessage(prepared).messageId);
  try {
    store.setItem(
      key,
      encodeSavedSend({ version: 1, phase: "prepared", environmentId, createdAt, prepared }),
    );
  } catch (cause) {
    const text = translatableMessage(
      msg("This device could not save the message, so it was not sent. Storage may be full."),
    );
    throw Object.assign(new Error(text.message, { cause }), text);
  }
  hold(key);
  return key;
}

function readSavedSend(key: string): SavedSend | null {
  const text = storage()?.getItem(key);
  if (text == null) return null;
  try {
    return decodeSavedSend(text);
  } catch {
    // Written by a newer version. It stays for that version to read.
    return null;
  }
}

export function markSavedSend(key: string, phase: SavedSendPhase) {
  const saved = readSavedSend(key);
  if (saved && saved.phase !== phase) storage()?.setItem(key, encodeSavedSend({ ...saved, phase }));
}

export function forgetSavedSend(key: string) {
  storage()?.removeItem(key);
  releases.get(key)?.();
  releases.delete(key);
}

function savedKeys(): string[] {
  const store = storage();
  return store ? Object.keys(store).filter((key) => key.startsWith(PREFIX)) : [];
}

/** Whether this exact message is saved here, and so needs no second copy from elsewhere. */
export function hasSavedSend(messageId: MessageId): boolean {
  const end = `,${JSON.stringify(messageId)}]`;
  return savedKeys().some((key) => key.endsWith(end) && readSavedSend(key) !== null);
}

/** Hands over each message an earlier window left behind, once no other window holds it. */
export function adoptSavedSends(
  adopt: (key: string, saved: SavedSend, provenUnissued: boolean) => void,
) {
  for (const key of savedKeys()) {
    hold(key, () => {
      const saved = readSavedSend(key);
      // Without locks another open window may be issuing it right now.
      if (saved)
        adopt(key, saved, saved.phase === "prepared" && globalThis.navigator?.locks !== undefined);
    });
  }
}

export function clearSavedSends(environmentId: EnvironmentId) {
  for (const key of savedKeys())
    if (readSavedSend(key)?.environmentId === environmentId) forgetSavedSend(key);
}
