import type { CodexAppServerClientOptions } from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * A newer Codex can send lifecycle notifications the generated schema rejects. Recovery keeps
 * what the adapter needs to match and settle the active turn and drops what this build cannot
 * read; the adapter's own turn matching and terminal idempotency still apply. An unknown turn
 * status deliberately becomes a failure, so a turn this build cannot read never reports success.
 */
export const CODEX_EVENT_UNDECODABLE = "codex_event_undecodable";

const KNOWN_TURN_STATUSES: ReadonlySet<string> = new Set(
  CodexSchema.V2TurnCompletedNotification__TurnStatus.literals,
);

interface TurnErrorGuards {
  readonly codexErrorInfo: (value: unknown) => boolean;
  readonly misalignment: (value: unknown) => boolean;
}

const isTurnItem = Schema.is(CodexSchema.V2TurnCompletedNotification__ThreadItem);
const isUserInput = Schema.is(CodexSchema.V2TurnCompletedNotification__UserInput);
const isItemsView = Schema.is(CodexSchema.V2TurnCompletedNotification__TurnItemsView);

const turnCompletedErrorGuards: TurnErrorGuards = {
  codexErrorInfo: Schema.is(CodexSchema.V2TurnCompletedNotification__CodexErrorInfo),
  misalignment: Schema.is(CodexSchema.V2TurnCompletedNotification__MisalignmentErrorDetails),
};
const errorNotificationGuards: TurnErrorGuards = {
  codexErrorInfo: Schema.is(CodexSchema.V2ErrorNotification__CodexErrorInfo),
  misalignment: Schema.is(CodexSchema.V2ErrorNotification__MisalignmentErrorDetails),
};

const isOptionalInteger = (value: unknown): value is number | null =>
  value === null || Number.isSafeInteger(value);

/** Keeps the message and the native error code, even when its variant shape is unknown. */
function recoverTurnError(value: unknown, guards: TurnErrorGuards) {
  if (!Predicate.isObject(value) || typeof value.message !== "string") return undefined;
  const info = value.codexErrorInfo;
  const codexErrorInfo =
    info === undefined || info === null || guards.codexErrorInfo(info)
      ? info
      : Predicate.isObject(info)
        ? (Object.keys(info)[0] ?? null)
        : null;
  return {
    message: value.message,
    ...(value.additionalDetails === null || typeof value.additionalDetails === "string"
      ? { additionalDetails: value.additionalDetails }
      : {}),
    ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
    ...(value.misalignment === null || guards.misalignment(value.misalignment)
      ? { misalignment: value.misalignment }
      : {}),
  };
}

/**
 * A user message proves Codex recorded the prompt, so an unreadable one is kept as a stand-in
 * with its readable parts; dropping it would make an interrupted turn look like a dropped prompt
 * and let Resume deliver the prompt again. Other unreadable items are dropped.
 */
function recoverTurnItem(item: unknown): ReadonlyArray<unknown> {
  if (isTurnItem(item)) return [item];
  if (!Predicate.isObject(item) || item.type !== "userMessage" || typeof item.id !== "string")
    return [];
  return [
    {
      type: "userMessage",
      id: item.id,
      content: Array.isArray(item.content) ? item.content.filter(isUserInput) : [],
      ...(item.clientId === null || typeof item.clientId === "string"
        ? { clientId: item.clientId }
        : {}),
    },
  ];
}

function undecodableStatusMessage(status: unknown, nativeMessage: string | undefined) {
  const note =
    `Codex reported a turn status (${JSON.stringify(status) ?? "missing"}) this Jones Code ` +
    "version cannot read. The installed Codex is newer than Jones Code supports.";
  return nativeMessage === undefined ? note : `${nativeMessage}\n\n${note}`;
}

function recoverTurnCompleted(params: unknown): unknown {
  if (!Predicate.isObject(params) || typeof params.threadId !== "string") return undefined;
  const turn = params.turn;
  if (!Predicate.isObject(turn) || typeof turn.id !== "string") return undefined;
  const error = recoverTurnError(turn.error, turnCompletedErrorGuards);
  const statusKnown = typeof turn.status === "string" && KNOWN_TURN_STATUSES.has(turn.status);
  return {
    threadId: params.threadId,
    turn: {
      id: turn.id,
      items: Array.isArray(turn.items) ? turn.items.flatMap(recoverTurnItem) : [],
      ...(isItemsView(turn.itemsView) ? { itemsView: turn.itemsView } : {}),
      ...(isOptionalInteger(turn.startedAt) ? { startedAt: turn.startedAt } : {}),
      ...(isOptionalInteger(turn.completedAt) ? { completedAt: turn.completedAt } : {}),
      ...(isOptionalInteger(turn.durationMs) ? { durationMs: turn.durationMs } : {}),
      ...(statusKnown
        ? { status: turn.status, ...(error === undefined ? {} : { error }) }
        : {
            status: "failed",
            error: {
              message: undecodableStatusMessage(turn.status, error?.message),
              codexErrorInfo: CODEX_EVENT_UNDECODABLE,
            },
          }),
    },
  };
}

function recoverError(params: unknown): unknown {
  // Without willRetry the error cannot be told apart from a retry announcement, so it is dropped.
  if (
    !Predicate.isObject(params) ||
    typeof params.threadId !== "string" ||
    typeof params.turnId !== "string" ||
    typeof params.willRetry !== "boolean"
  )
    return undefined;
  const error = recoverTurnError(params.error, errorNotificationGuards);
  if (error === undefined) return undefined;
  return {
    threadId: params.threadId,
    turnId: params.turnId,
    willRetry: params.willRetry,
    error,
  };
}

export const recoverUndecodableCodexNotification: NonNullable<
  CodexAppServerClientOptions["recoverUndecodableNotification"]
> = (method, params) => {
  switch (method) {
    case "turn/completed":
      return recoverTurnCompleted(params);
    case "error":
      return recoverError(params);
    default:
      return undefined;
  }
};

export const codexUndecodableLifecycleOptions = {
  recoverUndecodableNotification: recoverUndecodableCodexNotification,
} satisfies CodexAppServerClientOptions;
