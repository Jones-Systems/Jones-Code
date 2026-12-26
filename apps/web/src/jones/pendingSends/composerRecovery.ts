import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { type M, msg } from "gt-react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import { readAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  asKnownContextRecord,
  copyableAttachmentContextRecord,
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

/**
 * Returns true only when Copy reproduces the full failed message (text or copyable attachments,
 * no uncopyable attachment, and no non-inline/top-level context lost), allowing row dismissal.
 */
export function notifyFailedSendKeptDraft(input: {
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
  readonly m: M;
  readonly uncertain?: boolean;
}): boolean {
  const { environmentId, threadId, draftText, outgoingMessageContext, attachments, m, uncertain } =
    input;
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
  const hasText = draftText.trim().length > 0;
  let hasUnrestorableContext =
    outgoingMessageContext !== undefined &&
    (outgoingMessageContext.checkoutRecreation !== undefined ||
      outgoingMessageContext.checkoutRecovery !== undefined ||
      outgoingMessageContext.ownerAnswer !== undefined ||
      outgoingMessageContext.guest !== undefined);
  const inlineContextIds = new Set(collectInlineContextIds(draftText));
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
  let allAttachmentsCopyable = true;
  for (const attachment of attachments) {
    const record = copyableAttachmentContextRecord(attachment, readAttachmentUpload(attachment.id));
    if (!record) {
      allAttachmentsCopyable = false;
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
  const hasContent = hasText || attachments.length > 0;
  const canRestoreByCopy = hasContent && allAttachmentsCopyable && !hasUnrestorableContext;
  // Attachments sent beside the text get a chip, so the copy carries every one of them.
  const failedText =
    standaloneReferences.length === 0
      ? draftText
      : hasText
        ? `${draftText}\n${standaloneReferences.join(" ")}`
        : standaloneReferences.join(" ");
  const failedFragment =
    failedRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: { environmentId, threadId },
          records: failedRecords,
        });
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
                // Text alone would paste chips with no attachment behind them.
                void writeTextToClipboard(
                  failedText,
                  {
                    target: "failed message",
                    unavailableMessage: msg(
                      "Clipboard API is unavailable while copying failed message.",
                    ),
                    failureMessage: msg("Failed to copy failed message to the clipboard."),
                  },
                  failedFragment
                    ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: failedFragment }
                    : undefined,
                  { requireHtml: failedFragment !== null },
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
              },
            },
          }
        : {}),
    }),
  );
  return canRestoreByCopy;
}
