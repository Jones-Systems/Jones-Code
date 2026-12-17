import type { CodexAppServerClientOptions } from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * A newer Codex can send turn/completed, error and item/completed notifications the schema
 * rejects. Recovery keeps what the adapter needs to settle the turn or read the item, and drops
 * the rest. An unknown turn status deliberately becomes a failure, so a turn this build cannot
 * read never reports success.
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

type Guard = (value: unknown) => boolean;

const isString = (value: unknown): value is string => typeof value === "string";
const isStringOrNull: Guard = (value) => value === null || isString(value);
const isBooleanOrNull: Guard = (value) => value === null || typeof value === "boolean";
const isIntegerOrNull: Guard = (value) => value === null || Number.isSafeInteger(value);
const orNull =
  (guard: Guard): Guard =>
  (value) =>
    value === null || guard(value);

const itemGuards = {
  phase: Schema.is(CodexSchema.V2ItemCompletedNotification__MessagePhase),
  delivery: Schema.is(CodexSchema.V2ItemCompletedNotification__AgentMessageDelivery),
  memoryCitation: Schema.is(CodexSchema.V2ItemCompletedNotification__MemoryCitation),
  question: Schema.is(CodexSchema.V2ItemCompletedNotification__AsyncUserInputQuestion),
  userInput: Schema.is(CodexSchema.V2ItemCompletedNotification__UserInput),
  commandAction: Schema.is(CodexSchema.V2ItemCompletedNotification__CommandAction),
  commandSource: Schema.is(CodexSchema.V2ItemCompletedNotification__CommandExecutionSource),
  commandStatus: Schema.is(CodexSchema.V2ItemCompletedNotification__CommandExecutionStatus),
  fileChange: Schema.is(CodexSchema.V2ItemCompletedNotification__FileUpdateChange),
  patchStatus: Schema.is(CodexSchema.V2ItemCompletedNotification__PatchApplyStatus),
  mcpStatus: Schema.is(CodexSchema.V2ItemCompletedNotification__McpToolCallStatus),
  mcpResult: Schema.is(CodexSchema.V2ItemCompletedNotification__McpToolCallResult),
  mcpError: Schema.is(CodexSchema.V2ItemCompletedNotification__McpToolCallError),
  mcpAppUi: Schema.is(CodexSchema.V2ItemCompletedNotification__McpAppUi),
  mcpAppContext: Schema.is(CodexSchema.V2ItemCompletedNotification__McpToolCallAppContext),
  dynamicStatus: Schema.is(CodexSchema.V2ItemCompletedNotification__DynamicToolCallStatus),
  dynamicContent: Schema.is(
    CodexSchema.V2ItemCompletedNotification__DynamicToolCallOutputContentItem,
  ),
  webSearchAction: Schema.is(CodexSchema.V2ItemCompletedNotification__WebSearchAction),
  json: Schema.is(Schema.Json),
} satisfies Record<string, Guard>;

/** Copies the listed optional fields that this build can read and drops the rest. */
function readable(item: Record<string, unknown>, fields: Record<string, Guard>) {
  const kept: Record<string, unknown> = {};
  for (const [name, guard] of Object.entries(fields)) {
    if (item[name] !== undefined && guard(item[name])) kept[name] = item[name];
  }
  return kept;
}

/** An array field keeps its readable elements, and is left out when it is not an array. */
function readableElements(item: Record<string, unknown>, name: string, guard: Guard) {
  const value = item[name];
  return Array.isArray(value) ? { [name]: value.filter(guard) } : {};
}

const readableStrings = (item: Record<string, unknown>, name: string) =>
  readableElements(item, name, isString);

/**
 * A status this build cannot read ends as failed, like an unknown turn status, so an item it
 * cannot interpret never reports success.
 */
const statusOrFailed = (status: unknown, guard: Guard) => (guard(status) ? status : "failed");

/**
 * Builds the readable core of a completed item whose full shape this build rejects. Message items
 * keep their text; tool items keep their identity, status and result. Item types this build cannot
 * interpret at all (unknown, or with unreadable required fields) are dropped, as before.
 */
function recoverCompletedItem(item: Record<string, unknown>): unknown {
  const { id, type } = item;
  if (!isString(id) || !isString(type)) return undefined;
  switch (type) {
    case "agentMessage":
      return isString(item.text)
        ? {
            type,
            id,
            text: item.text,
            ...readable(item, {
              phase: orNull(itemGuards.phase),
              delivery: orNull(itemGuards.delivery),
              memoryCitation: orNull(itemGuards.memoryCitation),
            }),
            ...(item.questions === null ? { questions: null } : {}),
            ...readableElements(item, "questions", itemGuards.question),
          }
        : undefined;
    case "plan":
      return isString(item.text) ? { type, id, text: item.text } : undefined;
    case "reasoning":
      return {
        type,
        id,
        ...readableStrings(item, "summary"),
        ...readableStrings(item, "content"),
      };
    case "userMessage":
      return {
        type,
        id,
        content: Array.isArray(item.content) ? item.content.filter(itemGuards.userInput) : [],
        ...readable(item, { clientId: isStringOrNull }),
      };
    case "contextCompaction":
      return { type, id };
    case "commandExecution":
      return isString(item.command) && isString(item.cwd)
        ? {
            type,
            id,
            command: item.command,
            cwd: item.cwd,
            status: statusOrFailed(item.status, itemGuards.commandStatus),
            commandActions: Array.isArray(item.commandActions)
              ? item.commandActions.filter(itemGuards.commandAction)
              : [],
            ...readable(item, {
              aggregatedOutput: isStringOrNull,
              durationMs: isIntegerOrNull,
              exitCode: isIntegerOrNull,
              pluginId: isStringOrNull,
              processId: isStringOrNull,
              scriptPath: isStringOrNull,
              source: itemGuards.commandSource,
            }),
          }
        : undefined;
    case "fileChange":
      return {
        type,
        id,
        status: statusOrFailed(item.status, itemGuards.patchStatus),
        changes: Array.isArray(item.changes) ? item.changes.filter(itemGuards.fileChange) : [],
      };
    case "mcpToolCall":
      return isString(item.server) && isString(item.tool)
        ? {
            type,
            id,
            server: item.server,
            tool: item.tool,
            arguments: itemGuards.json(item.arguments) ? item.arguments : null,
            status: statusOrFailed(item.status, itemGuards.mcpStatus),
            ...readable(item, {
              appContext: orNull(itemGuards.mcpAppContext),
              durationMs: isIntegerOrNull,
              error: orNull(itemGuards.mcpError),
              mcpAppResourceUri: isStringOrNull,
              mcpAppUi: orNull(itemGuards.mcpAppUi),
              pluginId: isStringOrNull,
              readOnlyHint: isBooleanOrNull,
              result: orNull(itemGuards.mcpResult),
            }),
          }
        : undefined;
    case "dynamicToolCall":
      return isString(item.tool)
        ? {
            type,
            id,
            tool: item.tool,
            arguments: itemGuards.json(item.arguments) ? item.arguments : null,
            status: statusOrFailed(item.status, itemGuards.dynamicStatus),
            ...readable(item, {
              durationMs: isIntegerOrNull,
              namespace: isStringOrNull,
              success: isBooleanOrNull,
            }),
            ...(item.contentItems === null ? { contentItems: null } : {}),
            ...readableElements(item, "contentItems", itemGuards.dynamicContent),
          }
        : undefined;
    case "webSearch":
      return isString(item.query)
        ? {
            type,
            id,
            query: item.query,
            ...readable(item, { action: orNull(itemGuards.webSearchAction) }),
          }
        : undefined;
    default:
      return undefined;
  }
}

const isItemCompleted = Schema.is(CodexSchema.V2ItemCompletedNotification);

/**
 * A reshaped `item/completed` would lose its assistant output or tool result while the turn still
 * settles, so its readable core is kept and re-checked against the strict schema. `now` replaces
 * an unreadable completion time.
 */
export function recoverItemCompleted(params: unknown, now: () => number = Date.now): unknown {
  if (!Predicate.isObject(params) || !isString(params.threadId) || !isString(params.turnId))
    return undefined;
  if (!Predicate.isObject(params.item)) return undefined;
  const item = recoverCompletedItem(params.item);
  if (item === undefined) return undefined;
  const recovered = {
    threadId: params.threadId,
    turnId: params.turnId,
    completedAtMs: Number.isSafeInteger(params.completedAtMs) ? params.completedAtMs : now(),
    item,
  };
  return isItemCompleted(recovered) ? recovered : undefined;
}

export const recoverUndecodableCodexNotification: NonNullable<
  CodexAppServerClientOptions["recoverUndecodableNotification"]
> = (method, params) => {
  switch (method) {
    case "turn/completed":
      return recoverTurnCompleted(params);
    case "error":
      return recoverError(params);
    case "item/completed":
      return recoverItemCompleted(params);
    default:
      return undefined;
  }
};

export const codexUndecodableLifecycleOptions = {
  recoverUndecodableNotification: recoverUndecodableCodexNotification,
} satisfies CodexAppServerClientOptions;
