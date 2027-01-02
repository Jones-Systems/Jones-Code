import {
  collectInlineContextIds,
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { PreparedThreadTurn } from "@t3tools/client-runtime/operations";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  isAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { type M, msg } from "gt-react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import { readAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  asKnownContextRecord,
  attachmentContextRecord,
  copyableAttachmentContextRecord,
  fileContextReference,
  imageContextReference,
} from "../../lib/composerContextRecords";
import {
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";
import {
  clearSubmittedComposer,
  restoreFailedComposerSend,
} from "../../components/chat/composerSendRecovery";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import {
  isFileAttachment,
  isImageAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
} from "../../types";
import type { PendingSend } from "./store";

// A launch may promote its draft while the first message is still unconfirmed.
export function createPendingComposerRecovery(
  readOwner: () => Parameters<typeof restoreFailedComposerSend>[0] | null,
) {
  let restored: { draft: ComposerThreadDraftState | null } | undefined;
  return {
    rejected() {
      if (restored) return true;
      const owner = readOwner();
      if (owner && restoreFailedComposerSend(owner)) {
        restored = {
          draft: useComposerDraftStore.getState().getComposerDraft(owner.composerDraftTarget),
        };
      }
      return restored !== undefined;
    },
    accepted() {
      const owner = readOwner();
      if (!restored || !owner) return;
      const cleared = clearSubmittedComposer({
        ...owner,
        expectedDraft: restored.draft,
        resetCursor: () => owner.resetCursor({ cursor: 0, prompt: "", detectTrigger: false }),
      });
      if (
        cleared &&
        !owner.backgroundDraftOpened &&
        owner.currentRouteThreadKeyRef.current === owner.routeThreadKey &&
        owner.ownsEditor?.() !== false
      ) {
        owner.composerImagesRef.current = [];
        owner.composerFilesRef.current = [];
        owner.composerTerminalContextsRef.current = [];
        if (owner.composerEnvironmentContextsRef) owner.composerEnvironmentContextsRef.current = [];
      }
      restored = undefined;
    },
  };
}

function writeMessageToClipboard(text: string, fragment: string | null, m: M) {
  // Text alone would paste chips with no attachment behind them.
  void writeTextToClipboard(
    text,
    {
      target: "failed message",
      unavailableMessage: msg("Clipboard API is unavailable while copying failed message."),
      failureMessage: msg("Failed to copy failed message to the clipboard."),
    },
    fragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment } : undefined,
    { requireHtml: fragment !== null },
  ).catch((error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          error instanceof Error
            ? error.message
            : m(msg("Failed to copy failed message to the clipboard.")),
      }),
    );
  });
}

function preparedCopySource(prepared: PreparedThreadTurn) {
  const message =
    prepared.method === ORCHESTRATION_V2_WS_METHODS.launchThread
      ? prepared.payload.initialMessage
      : prepared.payload;
  return {
    text: message.text,
    attachments: message.attachments,
    context: message.context,
  };
}

function hasCopyableUserText(rawText: string, strippedText: string): boolean {
  return !isAttachmentOnlyBootstrapPrompt(rawText) && strippedText.trim().length > 0;
}

function attachmentForEnvironment(
  attachment: ComposerImageAttachment | ComposerFileAttachment,
  environmentId: EnvironmentId,
): ComposerImageAttachment | ComposerFileAttachment {
  if (
    attachment.type === "file" &&
    attachment.uploadedAttachmentId !== undefined &&
    attachment.uploadEnvironmentId !== environmentId
  ) {
    const {
      uploadedAttachmentId: _uploadedAttachmentId,
      uploadEnvironmentId: _uploadEnvironmentId,
      ...withoutForeignUpload
    } = attachment;
    return withoutForeignUpload;
  }
  return attachment;
}

function prepareFallbackPendingCopy(entry: Pick<PendingSend, "environmentId" | "message">) {
  const source = entry.message;
  const withoutBootstrap = stripAttachmentOnlyBootstrapPrompt(source.text);
  const copyableAttachments: Array<{
    readonly attachment: ChatImageAttachment | ChatFileAttachment;
    readonly attachmentId: string;
  }> = [];
  const copyableContextIds = new Set<string>();
  const copyableLocalIds = new Set<string>();
  const uncopyableContextIds = new Set<string>();
  for (const attachment of source.attachments ?? []) {
    if (!isImageAttachment(attachment) && !isFileAttachment(attachment)) continue;
    const contextId = toKindScopedComposerContextId(attachment.type, attachment.id);
    const upload = readAttachmentUpload(attachment.id);
    if (upload?.status === "ready" && upload.environmentId === entry.environmentId) {
      copyableAttachments.push({ attachment, attachmentId: upload.attachmentId });
      copyableContextIds.add(contextId);
      copyableLocalIds.add(attachment.id);
    } else {
      uncopyableContextIds.add(contextId);
    }
  }
  for (const candidate of source.context?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind !== "image" && record?.kind !== "file") continue;
    if (!copyableContextIds.has(record.contextId) && !copyableLocalIds.has(record.attachmentId)) {
      uncopyableContextIds.add(record.contextId);
    }
  }
  const baseText =
    uncopyableContextIds.size === 0
      ? withoutBootstrap
      : removeInlineContextReference(withoutBootstrap, uncopyableContextIds).prompt;
  return {
    baseText,
    hasUserText: hasCopyableUserText(source.text, baseText),
    copyableAttachments,
  };
}

/** Whether Copy on this pending row can reproduce at least some message text or attachment. */
export function canCopyPendingMessage(
  entry: Pick<PendingSend, "environmentId" | "message" | "prepared" | "savedKey" | "copy">,
): boolean {
  if (entry.prepared !== undefined || entry.savedKey !== undefined) {
    const source = entry.prepared ? preparedCopySource(entry.prepared) : entry.message;
    return (
      hasCopyableUserText(source.text, stripAttachmentOnlyBootstrapPrompt(source.text)) ||
      (source.attachments?.some(
        (attachment) => isImageAttachment(attachment) || isFileAttachment(attachment),
      ) ??
        false)
    );
  }
  if (entry.copy !== undefined) return true;
  const { hasUserText, copyableAttachments } = prepareFallbackPendingCopy(entry);
  return hasUserText || copyableAttachments.length > 0;
}

/** Copies a saved, prepared, or failed message with any server-backed or in-memory attachments. */
export function copyPendingMessage(
  entry: Pick<
    PendingSend,
    "environmentId" | "threadId" | "message" | "prepared" | "savedKey" | "copy"
  >,
  m: M,
) {
  const { environmentId, threadId } = entry;
  if (entry.prepared === undefined && entry.savedKey === undefined && entry.copy !== undefined) {
    entry.copy();
    return;
  }
  const serverBacked = entry.prepared !== undefined || entry.savedKey !== undefined;
  const source = entry.prepared ? preparedCopySource(entry.prepared) : entry.message;
  const fallback = serverBacked ? null : prepareFallbackPendingCopy(entry);
  const baseText = fallback ? fallback.baseText : stripAttachmentOnlyBootstrapPrompt(source.text);
  const hasUserText = fallback ? fallback.hasUserText : hasCopyableUserText(source.text, baseText);
  const inline = new Set(collectInlineContextIds(baseText));
  const records: ComposerContextRecord[] = serverBacked
    ? [...(source.context?.records ?? [])]
    : (source.context?.records ?? []).filter((candidate) => {
        const record = asKnownContextRecord(candidate);
        if (record?.kind === "image" || record?.kind === "file") return false;
        return inline.has(candidate.contextId);
      });
  const chips: string[] = [];
  const attachmentsToCopy: ReadonlyArray<{
    readonly attachment: ChatImageAttachment | ChatFileAttachment;
    readonly attachmentId: string;
  }> = fallback
    ? fallback.copyableAttachments
    : (source.attachments ?? []).flatMap((attachment) =>
        isImageAttachment(attachment) || isFileAttachment(attachment)
          ? [{ attachment, attachmentId: attachment.id }]
          : [],
      );
  for (const { attachment, attachmentId } of attachmentsToCopy) {
    const known = records
      .map(asKnownContextRecord)
      .find(
        (record) =>
          (record?.kind === "image" || record?.kind === "file") &&
          record.attachmentId === attachmentId,
      );
    const record = known ?? attachmentContextRecord({ attachment, attachmentId });
    if (!known) records.push(record);
    if (!inline.has(record.contextId)) chips.push(formatInlineContextReference(record));
  }
  if (!hasUserText && chips.length === 0 && records.length === 0) return;
  const text =
    chips.length === 0
      ? baseText
      : baseText.trim().length > 0
        ? `${baseText}\n${chips.join(" ")}`
        : chips.join(" ");
  if (text.trim().length === 0 && records.length === 0) return;
  writeMessageToClipboard(
    text,
    records.length === 0
      ? null
      : encodeComposerContextFragment({ version: 1, source: { environmentId, threadId }, records }),
    m,
  );
}

interface FailedDraftCopyInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftText: string;
  readonly outgoingMessageContext:
    | {
        readonly records?: ReadonlyArray<ComposerContextRecord>;
        readonly checkoutRecreation?: unknown;
        readonly checkoutRecovery?: unknown;
        readonly ownerAnswer?: unknown;
        readonly guest?: unknown;
      }
    | undefined;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
}

function buildCopyableDraftPayload(input: FailedDraftCopyInput) {
  const { environmentId, threadId, draftText, outgoingMessageContext, attachments } = input;
  const withoutBootstrap = stripAttachmentOnlyBootstrapPrompt(draftText);
  const hasText = hasCopyableUserText(draftText, withoutBootstrap);
  let hasUnrestorableContext =
    outgoingMessageContext !== undefined &&
    (outgoingMessageContext.checkoutRecreation !== undefined ||
      outgoingMessageContext.checkoutRecovery !== undefined ||
      outgoingMessageContext.ownerAnswer !== undefined ||
      outgoingMessageContext.guest !== undefined);
  const inlineContextIds = new Set(collectInlineContextIds(withoutBootstrap));
  const failedRecords: ComposerContextRecord[] = [];
  const screenshotContextIds = new Set<string>();
  const contextAttachmentIds = new Set<string>();
  for (const candidate of outgoingMessageContext?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind === "image" || record?.kind === "file") {
      contextAttachmentIds.add(record.attachmentId);
      continue;
    }
    if (!inlineContextIds.has(candidate.contextId)) {
      hasUnrestorableContext = true;
      continue;
    }
    failedRecords.push(candidate);
    if (record?.kind === "preview-annotation" && record.screenshotContextId) {
      screenshotContextIds.add(record.screenshotContextId);
    }
  }
  const failedFiles = new Map<string, File>();
  const standaloneReferences: string[] = [];
  const copiedAttachmentIds = new Set<string>();
  const uncopyableContextIds = new Set<string>();
  let allAttachmentsCopyable = true;
  for (const attachment of attachments) {
    const rawUpload = readAttachmentUpload(attachment.id);
    const upload = rawUpload?.environmentId === environmentId ? rawUpload : undefined;
    const record = copyableAttachmentContextRecord(
      attachmentForEnvironment(attachment, environmentId),
      upload,
    );
    if (!record) {
      allAttachmentsCopyable = false;
      uncopyableContextIds.add(
        attachment.type === "image"
          ? imageContextReference(attachment).contextId
          : fileContextReference(attachment).contextId,
      );
      continue;
    }
    failedRecords.push(record);
    copiedAttachmentIds.add(record.attachmentId);
    if (attachment.file) failedFiles.set(record.attachmentId, attachment.file);
    if (!inlineContextIds.has(record.contextId) && !screenshotContextIds.has(record.contextId)) {
      standaloneReferences.push(
        formatInlineContextReference({
          kind: record.kind,
          contextId: record.contextId,
          label: record.label,
        }),
      );
    }
  }
  for (const attachmentId of contextAttachmentIds) {
    if (!copiedAttachmentIds.has(attachmentId)) {
      hasUnrestorableContext = true;
      break;
    }
  }
  const copyableText =
    uncopyableContextIds.size === 0
      ? withoutBootstrap
      : removeInlineContextReference(withoutBootstrap, uncopyableContextIds).prompt;
  const hasCopyableText = hasCopyableUserText(draftText, copyableText);
  const hasContent = hasText || attachments.length > 0;
  const hasCopyableContent = hasCopyableText || copiedAttachmentIds.size > 0;
  const canRestoreByCopy = hasContent && allAttachmentsCopyable && !hasUnrestorableContext;
  // Attachments sent beside the text get a chip, so the copy carries every one of them.
  const failedText =
    standaloneReferences.length === 0
      ? copyableText
      : copyableText.trim().length > 0
        ? `${copyableText}\n${standaloneReferences.join(" ")}`
        : standaloneReferences.join(" ");
  const failedFragment =
    failedRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: { environmentId, threadId },
          records: failedRecords,
        });
  return { canRestoreByCopy, hasCopyableContent, failedText, failedFragment, failedFiles };
}

/**
 * Builds a Copy action for a kept failed row before server preparation completes, preserving
 * copyable text and in-memory attachments without emitting chips for uncopyable attachments.
 */
export function createCopyFailedMessageAction(
  input: FailedDraftCopyInput & { readonly m: M },
): (() => void) | null {
  const { hasCopyableContent, failedText, failedFragment, failedFiles } =
    buildCopyableDraftPayload(input);
  if (!hasCopyableContent) return null;
  return () => {
    if (failedFragment) {
      rememberCopiedComposerAttachments(input.environmentId, failedFiles);
    }
    writeMessageToClipboard(failedText, failedFragment, input.m);
  };
}

/** Notifies the user when a send rejects after they switched to another thread or draft. */
export function notifyOffThreadFailedSend(input: {
  readonly title?: string;
  readonly description: string;
  readonly openLabel: string;
  readonly onOpen: () => void;
  readonly m: M;
}) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: input.title ?? input.m(msg("Message not sent")),
      description: input.description,
      timeout: 0,
      actionProps: {
        children: input.openLabel,
        onClick: input.onOpen,
      },
    }),
  );
}

/**
 * Returns true only when Copy reproduces the full failed message (text or copyable attachments,
 * no uncopyable attachment, and no non-inline/top-level context lost), allowing row dismissal.
 */
export function notifyFailedSendKeptDraft(
  input: FailedDraftCopyInput & {
    readonly m: M;
    readonly uncertain?: boolean;
  },
): boolean {
  const { environmentId, m, uncertain } = input;
  if (uncertain) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Message may not have been sent")),
        description: m(msg("Your new draft was kept.")),
        timeout: 0,
        data: { hideCopyButton: true },
      }),
    );
    return false;
  }
  const { canRestoreByCopy, failedText, failedFragment, failedFiles } =
    buildCopyableDraftPayload(input);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Message not sent")),
      description: canRestoreByCopy
        ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
        : m(msg("Your new draft was kept.")),
      timeout: 0,
      data: { hideCopyButton: true },
      ...(canRestoreByCopy
        ? {
            actionProps: {
              children: m(msg("Copy message")),
              onClick: () => {
                if (failedFragment) {
                  rememberCopiedComposerAttachments(environmentId, failedFiles);
                }
                writeMessageToClipboard(failedText, failedFragment, m);
              },
            },
          }
        : {}),
    }),
  );
  return canRestoreByCopy;
}
