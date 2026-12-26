import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { trimMessageText } from "@t3tools/shared/model";
import { randomHex } from "../../lib/uuid";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import {
  serializeComposerMessageForServer,
  uploadedComposerContext,
} from "../../lib/composerContext";
import type { PreparedTurnAttachments } from "../../lib/attachmentUpload";
import type {
  QueuedThreadMessage,
  QueuedThreadCreation,
  ThreadSettingsSnapshot,
} from "../../state/thread-outbox-model";

export function buildQueuedThreadCreationStartTurnInput(input: {
  readonly message: QueuedThreadMessage;
  readonly creation: QueuedThreadCreation;
  readonly projectCwd: string;
  readonly attachments: PreparedTurnAttachments["attachments"];
  readonly settings: ThreadSettingsSnapshot;
  readonly serverResolvesWorktreeBase: boolean;
  readonly serverSupportsRepoFreshness?: boolean;
  readonly serverSupportsAccountAutoRouting?: boolean;
  readonly inlineMessageContext?: boolean;
  readonly group?: ThreadGroup;
}) {
  const { message, creation, settings } = input;
  const start = buildProjectThreadStartTurnInput({
    projectId: creation.projectId,
    projectCwd: input.projectCwd,
    threadId: message.threadId,
    commandId: message.commandId,
    messageId: message.messageId,
    createdAt: message.createdAt,
    titleText: message.text,
    ...serializeComposerMessageForServer(
      trimMessageText(message.text),
      uploadedComposerContext(message.context, message.attachments, input.attachments),
      input.inlineMessageContext === true,
    ),
    uploadedAttachments: input.attachments,
    modelSelection: settings.modelSelection,
    runtimeMode: settings.runtimeMode,
    interactionMode: settings.interactionMode,
    workspaceMode: creation.workspaceMode,
    branch: creation.branch,
    worktreePath: creation.worktreePath,
    startFromOrigin: creation.startFromOrigin ?? false,
    ...(input.serverSupportsRepoFreshness && creation.baseFreshness !== undefined
      ? { baseFreshness: creation.baseFreshness }
      : {}),
    ...(creation.repositories === undefined ? {} : { worktreeRepositories: creation.repositories }),
    ...(creation.startsFromRepositoryDefaults === undefined
      ? {}
      : { startsFromRepositoryDefaults: creation.startsFromRepositoryDefaults }),
    ...(input.group ? { group: input.group } : {}),
    serverResolvesWorktreeBase: input.serverResolvesWorktreeBase,
    worktreeBranchName: buildTemporaryWorktreeBranchName(randomHex),
  });
  return message.accountRouting === undefined
    ? start
    : ({
        ...start,
        accountRouting: message.accountRouting,
        serverSupportsAccountAutoRouting: input.serverSupportsAccountAutoRouting === true,
      } satisfies StartThreadTurnInput);
}
