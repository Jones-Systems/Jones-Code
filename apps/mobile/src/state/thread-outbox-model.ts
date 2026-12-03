import { isTransportConnectionErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AccountRouting,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationMessageContext,
  OrchestrationV2WorktreeBaseFreshness,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  type ModelSelection as ModelSelectionType,
  type ProjectId as ProjectIdType,
  type ProviderInteractionMode as ProviderInteractionModeType,
  type RuntimeMode as RuntimeModeType,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  AUTO_ROUTING_OUTBOX_VERSION,
  preparedUsesAutomaticAccounts,
} from "../jones/accountRouting/outbox";
import { resolveQueuedModelSelection } from "../jones/threadConfiguration/modelSelection";
import {
  QueuedThreadIssuance,
  queuedThreadTurnMatches,
} from "../jones/threadConfiguration/outboxDeliveryContract";
import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { withImplicitFastModeSelection } from "../lib/providerOptions";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";

// Keep writing the embedded baseline's format while accepting newer upstream rows.
const THREAD_OUTBOX_SCHEMA_VERSION = 3;
const THREAD_OUTBOX_MAX_RETRY_DELAY_MS = 16_000;

const QueuedThreadCreationSchema = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  workspaceMode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  baseFreshness: Schema.optional(OrchestrationV2WorktreeBaseFreshness),
  pullRequestReference: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(Schema.String)),
  startsFromRepositoryDefaults: Schema.optional(Schema.Boolean),
});

export const QueuedThreadMessageSchema = Schema.Struct({
  schemaVersion: Schema.Literals([
    1,
    2,
    THREAD_OUTBOX_SCHEMA_VERSION,
    4,
    AUTO_ROUTING_OUTBOX_VERSION,
  ]),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  restoreToDraft: Schema.optional(Schema.Boolean),
  fromOrchestrator: Schema.optionalKey(Schema.Literal(true)),
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  modelSelection: Schema.optional(ModelSelection),
  accountRouting: Schema.optional(AccountRouting),
  modelSelectionExplicit: Schema.optional(Schema.Boolean),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  freshContext: Schema.optional(Schema.Boolean),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  creation: Schema.optional(QueuedThreadCreationSchema),
  issuance: Schema.optional(QueuedThreadIssuance),
  createdAt: IsoDateTime,
  enqueueOrder: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

const decodeStoredQueuedThreadMessage = Schema.decodeUnknownSync(QueuedThreadMessageSchema);
const encodeStoredQueuedThreadMessage = Schema.encodeUnknownSync(QueuedThreadMessageSchema);

export interface QueuedThreadCreation {
  readonly projectId: ProjectIdType;
  readonly projectTitle?: string;
  readonly projectCwd?: string;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean;
  readonly baseFreshness?: OrchestrationV2WorktreeBaseFreshness;
  readonly pullRequestReference?: string;
  /** Tracked repositories the new worktree takes, by path; absent leaves the choice to the server. */
  readonly repositories?: ReadonlyArray<string>;
  /** The project folder is no Git repository, so a new worktree needs no base branch. */
  readonly startsFromRepositoryDefaults?: boolean;
}

export interface QueuedThreadMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly text: string;
  readonly restoreToDraft?: boolean;
  readonly fromOrchestrator?: true;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly modelSelection?: ModelSelectionType;
  readonly accountRouting?: AccountRouting;
  readonly modelSelectionExplicit?: boolean;
  readonly runtimeMode?: RuntimeModeType;
  readonly interactionMode?: ProviderInteractionModeType;
  /** Captured at enqueue because draining may occur long after the tap. */
  readonly dispatchMode?: ComposerDispatchMode;
  /** Sends "When you return"'s `/compact` ahead of the message, which queues behind it. */
  readonly compactBeforeSend?: boolean;
  /** Starts a new provider session (`/clear`). */
  readonly freshContext?: boolean;
  readonly creation?: QueuedThreadCreation;
  readonly issuance?: QueuedThreadIssuance;
  readonly createdAt: string;
  readonly enqueueOrder?: number;
}

export interface ThreadSettingsSnapshot {
  readonly modelSelection: ModelSelectionType;
  readonly runtimeMode: RuntimeModeType;
  readonly interactionMode: ProviderInteractionModeType;
}

// Providers without a Build/Plan toggle always run in build mode.
function resolveProviderInteractionMode(
  provider: Pick<ServerProvider, "showInteractionModeToggle"> | undefined,
  interactionMode: ProviderInteractionModeType,
): ProviderInteractionModeType {
  return provider?.showInteractionModeToggle === false
    ? DEFAULT_PROVIDER_INTERACTION_MODE
    : interactionMode;
}

export function resolveQueuedThreadSettings(
  message: QueuedThreadMessage,
  thread: ThreadSettingsSnapshot,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "showInteractionModeToggle"> & {
      readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
    }
  > = [],
): ThreadSettingsSnapshot {
  const modelSelection =
    message.accountRouting?.mode === "auto" && message.modelSelection !== undefined
      ? message.modelSelection
      : withImplicitFastModeSelection(
          resolveQueuedModelSelection(message, thread.modelSelection),
          providers,
        );
  const provider = providers.find(
    (candidate) => candidate.instanceId === modelSelection.instanceId,
  );
  return {
    modelSelection,
    runtimeMode: message.runtimeMode ?? thread.runtimeMode,
    interactionMode: resolveProviderInteractionMode(
      message.fromOrchestrator ? undefined : provider,
      message.interactionMode ?? thread.interactionMode,
    ),
  };
}

export function modelSelectionsEqual(left: ModelSelectionType, right: ModelSelectionType): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null)
  );
}

export function queuedCreationNeedsNewerOutboxReader(
  creation: Pick<QueuedThreadCreation, "repositories" | "startsFromRepositoryDefaults"> | undefined,
): boolean {
  return (
    creation?.repositories !== undefined || creation?.startsFromRepositoryDefaults !== undefined
  );
}

export function encodeQueuedThreadMessage(message: QueuedThreadMessage): unknown {
  const prepared = message.issuance?.state === "issued" ? message.issuance.prepared : undefined;
  const workspaceStrategy =
    prepared?.method === ORCHESTRATION_V2_WS_METHODS.launchThread
      ? prepared.payload.workspaceStrategy
      : undefined;
  // The embedded v3 reader drops these fields while keeping the same command ID.
  if (
    queuedCreationNeedsNewerOutboxReader(message.creation) ||
    (workspaceStrategy?.type === "worktree" && workspaceStrategy.repositories !== undefined)
  ) {
    throw new Error("Worktree repository settings require a compatible mobile outbox reader.");
  }
  const schemaVersion =
    message.accountRouting === undefined
      ? THREAD_OUTBOX_SCHEMA_VERSION
      : AUTO_ROUTING_OUTBOX_VERSION;
  validateQueuedAccountRouting(schemaVersion, message);
  return encodeStoredQueuedThreadMessage({
    schemaVersion,
    ...message,
  });
}

function validateQueuedAccountRouting(schemaVersion: number, message: QueuedThreadMessage) {
  const prepared = message.issuance?.state === "issued" ? message.issuance.prepared : undefined;
  if (schemaVersion === AUTO_ROUTING_OUTBOX_VERSION) {
    if (
      message.accountRouting?.mode !== "auto" ||
      !message.creation ||
      !message.modelSelection ||
      message.issuance === undefined ||
      (prepared && !queuedThreadTurnMatches(message, prepared))
    ) {
      throw new Error("Invalid automatic account selection in the queued launch.");
    }
  } else if (message.accountRouting !== undefined || preparedUsesAutomaticAccounts(prepared)) {
    throw new Error("Automatic account selection requires a compatible mobile outbox reader.");
  }
}

export function decodeQueuedThreadMessage(value: unknown): QueuedThreadMessage {
  const { schemaVersion, ...message } = decodeStoredQueuedThreadMessage(value);
  validateQueuedAccountRouting(schemaVersion, message);
  if (
    message.issuance?.state === "issued" &&
    !queuedThreadTurnMatches(message, message.issuance.prepared)
  ) {
    throw new Error("Queued message does not match its issued request.");
  }
  return message;
}

export function groupQueuedThreadMessages(
  messages: ReadonlyArray<QueuedThreadMessage>,
): Record<string, ReadonlyArray<QueuedThreadMessage>> {
  const deduplicated = new Map<MessageId, QueuedThreadMessage>();
  for (const message of messages) {
    deduplicated.set(message.messageId, message);
  }

  const grouped: Record<string, Array<QueuedThreadMessage>> = {};
  for (const message of deduplicated.values()) {
    const threadKey = scopedThreadKey(message.environmentId, message.threadId);
    (grouped[threadKey] ??= []).push(message);
  }
  for (const queue of Object.values(grouped)) {
    queue.sort((left, right) => {
      if (left.enqueueOrder !== undefined || right.enqueueOrder !== undefined) {
        return (left.enqueueOrder ?? 0) - (right.enqueueOrder ?? 0);
      }
      return left.createdAt.localeCompare(right.createdAt);
    });
  }
  return grouped;
}

export function flattenQueuedThreadMessages(
  queues: Record<string, ReadonlyArray<QueuedThreadMessage>>,
): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(queues).flat();
}

export function threadOutboxRetryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), THREAD_OUTBOX_MAX_RETRY_DELAY_MS);
}

export type ThreadOutboxDeliveryAction = "wait" | "remove" | "send";

export function resolveThreadOutboxDeliveryAction(input: {
  readonly isCreation: boolean;
  readonly threadExists: boolean;
  readonly shellStatus: EnvironmentShellStatus;
  readonly environmentConnected: boolean;
  /**
   * Set when the shell can leave idle subagent children out: absence alone is not deletion there,
   * only a settled family read without the row is.
   */
  readonly familyRead?: ThreadFamilyRead;
}): ThreadOutboxDeliveryAction {
  if (input.isCreation) {
    if (input.threadExists) {
      return "remove";
    }
    // Wait for live shells; an unsynchronized list can hide delivered creations and cause duplicate re-issuance.
    return input.environmentConnected && input.shellStatus === "live" ? "send" : "wait";
  }
  if (!input.threadExists) {
    return input.shellStatus === "live" &&
      (input.familyRead === undefined || input.familyRead === "settled")
      ? "remove"
      : "wait";
  }
  return input.environmentConnected ? "send" : "wait";
}

export type ThreadOutboxDispatchStep =
  | { readonly step: "wait" }
  | { readonly step: "remove" }
  | { readonly step: "retry" }
  | { readonly step: "restore"; readonly reason: string }
  | { readonly step: "send" };

export function resolveThreadOutboxDispatchStep(input: {
  readonly deliveryAction: ThreadOutboxDeliveryAction;
  readonly fileAttachments: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
  readonly serverConfig: { readonly maxFileUploadBytes: number | undefined } | null;
}): ThreadOutboxDispatchStep {
  if (input.deliveryAction !== "send") {
    return { step: input.deliveryAction };
  }
  if (input.serverConfig === null) {
    return { step: "retry" };
  }
  if (input.fileAttachments.length === 0) {
    return { step: "send" };
  }
  const maxBytes = input.serverConfig.maxFileUploadBytes;
  if (maxBytes === undefined) {
    return { step: "restore", reason: m(msg("This server does not support file attachments.")) };
  }
  const effectiveMaxBytes = clampFileAttachmentUploadBytes(maxBytes);
  const oversized = input.fileAttachments.find(
    (attachment) => attachment.sizeBytes > effectiveMaxBytes,
  );
  return oversized
    ? { step: "restore", reason: fileAttachmentTooLargeMessage(oversized.name, effectiveMaxBytes) }
    : { step: "send" };
}

export function isQueuedThreadCreationSendable(message: QueuedThreadMessage): boolean {
  if (!message.creation || queuedCreationNeedsNewerOutboxReader(message.creation)) {
    return false;
  }
  const hasContent = message.text.trim().length > 0 || message.attachments.length > 0;
  if (!hasContent || message.modelSelection === undefined) {
    return false;
  }
  return (
    message.creation.workspaceMode !== "worktree" ||
    message.creation.branch === null ||
    message.creation.branch.trim().length > 0
  );
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : null;
  }
  return typeof error === "string" ? error : null;
}

/** Dispatch/auth rejections invalidate payloads; other typed failures may be disconnected transports and must retry. */
export function shouldRetryThreadOutboxDelivery(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    switch (error._tag) {
      case "OrchestrationDispatchCommandError":
      case "EnvironmentAuthorizationError":
        return false;
      case "ConnectionTransientError":
      case "RpcClientError":
      case "EnvironmentRpcUnavailableError":
      case "EnvironmentNotRegisteredError":
        return true;
      // A shared upload's failure decides by what made the upload fail.
      case "AttachmentUploadError":
        return "cause" in error && shouldRetryThreadOutboxDelivery(error.cause);
      default:
        break;
    }
  }
  return isTransportConnectionErrorMessage(errorMessage(error));
}

export type ThreadOutboxCommandStage = "settings-sync" | "start-turn";
export type ThreadOutboxFailureAction = "retry" | "restore";

export function resolveThreadOutboxFailureAction(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
}): ThreadOutboxFailureAction {
  if (
    input.stage === "settings-sync" ||
    input.interrupted ||
    shouldRetryThreadOutboxDelivery(input.error)
  ) {
    return "retry";
  }
  return "restore";
}

export type AcknowledgedThreadMessage = QueuedThreadMessage & {
  /** The server sequence that committed the message; older servers do not report it. */
  readonly sequence?: number;
};
