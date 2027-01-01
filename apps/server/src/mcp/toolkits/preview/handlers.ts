import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { PreviewSavedDownload } from "@t3tools/contracts/jones/previewDownloads";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotPixels,
  type PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";
import { refuseSecretRefInput } from "../../../jones/previewPrivacy/secretRefGuard.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts/previewAutomation").PreviewAutomationError | OrchestratorMcpFailure,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  yield* refuseSecretRefInput(input);
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (["status", "open", "navigate", "snapshot", "privateSignIn", "selectTab"].includes(operation))
    return { result };
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return {
    result,
    ...(page?.url && /^https?:\/\//i.test(page.url) && page.url.length <= 4096
      ? { toolIcon: { _tag: "website" as const, pageUrl: page.url } }
      : {}),
  };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const missingActionTab = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "actionId requires an explicit tabId.",
  });

// An identified retry returns only the receipt. In particular, never fetch an icon or re-read
// the page to reconstruct the missing result.
const invokeIdentified = Effect.fn("PreviewToolkit.invokeIdentified")(function* <A>(
  operation: PreviewAutomationOperation,
  input: { readonly tabId?: PreviewTabId | undefined; readonly [key: string]: unknown },
  actionId: string,
  timeoutMs?: number,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  yield* refuseSecretRefInput({ ...input, actionId });
  const { tabId, ...operationInput } = input;
  if (tabId === undefined) return yield* missingActionTab();
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  return yield* broker.invokeAction<A>({
    scope,
    operation,
    input: operationInput,
    actionId,
    tabId,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
});

const invokeMutation = <A extends object>(
  operation: PreviewAutomationOperation,
  {
    actionId,
    ...input
  }: {
    readonly actionId?: string | undefined;
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) =>
  actionId === undefined
    ? invokeTargeted<A>(operation, input, timeoutMs)
    : invokeIdentified<A>(operation, input, actionId, timeoutMs).pipe(
        Effect.map((response) =>
          "receipt" in response ? response.receipt : { ...response.result },
        ),
      );

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});
const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: unknown,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );
  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }
  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;
  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }
  const finalId = `${threadSegment}-${uuid}-${extension}`;
  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });
  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    Effect.catchIf(
      (cause) =>
        cause._tag !== "PreviewAutomationRecordingTransferError" &&
        cause.reason._tag === "NotFound",
      () => validateFile(finalPath),
    ),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;
  return { ...recording, id: finalId, path: finalPath };
});

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeMutation<PreviewAutomationStatus>("dialog", input),
  ),
  preview_private_sign_in: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("privateSignIn", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      if (input?.actionId === undefined)
        return yield* invokeTargeted<PreviewAutomationStatus>("status", input ?? {});
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      yield* refuseSecretRefInput(input);
      const { tabId, actionId } = input;
      if (tabId === undefined) return yield* missingActionTab();
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      return yield* broker.actionStatus(scope, { tabId, actionId });
    }),
  ),
  preview_select_tab: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("selectTab", input),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, ...input }) =>
    Effect.gen(function* () {
      const opened = yield* invokeTargeted<PreviewAutomationStatus>(
        "open",
        normalizePreviewOpenInput(
          target === undefined && url !== undefined ? { ...input, url } : input,
        ),
      );
      if (target === undefined || opened.tabId === null) return opened;
      return yield* invokeTargeted<PreviewAutomationStatus>("navigate", {
        target,
        tabId: opened.tabId,
        ...((input.open ?? input.show) === true
          ? { [PreviewAutomationBroker.explicitReveal]: true }
          : {}),
      });
    }),
  ),
  preview_navigate: McpToolAccess.actsAsCaller((input) =>
    invokeMutation<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  ),
  preview_resize: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  ),
  preview_set_appearance: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  ),
  preview_snapshot: McpToolAccess.readsAsCaller((input) => {
    const { includeImage, save, ...operationInput } = input ?? {};
    if (operationInput.diagnosticsOnly && (includeImage || save)) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "diagnosticsOnly cannot include or save a screenshot.",
        }),
      );
    }
    // The saved file is for people, so it keeps the resolution the agent's image is capped below.
    return invokeTargeted<
      | PreviewAutomationSnapshot
      | PreviewAutomationSnapshotMetadata
      | PreviewAutomationSnapshotPixels
    >("snapshot", {
      ...operationInput,
      ...(save === true ? { fullScreenshot: true } : {}),
      ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
      ...(save === true && includeImage !== true ? { pageDetailsRequired: false } : {}),
    });
  }),
  preview_act: McpToolAccess.actsAsCaller(({ action, ...input }) =>
    // Jones: refused before decoding, whose errors can quote a field's value.
    refuseSecretRefInput(input).pipe(
      Effect.andThen(
        // The flat schema offers modifiers to every action; decoding would silently drop them.
        input.modifiers !== undefined && !("modifiers" in PreviewAutomationActInputs[action].fields)
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${action} does not take modifiers; only press does.`,
              }),
            )
          : decodeActInput[action](input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
              ),
            ),
      ),
      Effect.flatMap((decoded) =>
        invokeMutation<object>(
          action,
          { ...decoded, actionId: input.actionId },
          "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
        ),
      ),
    ),
  ),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, actionId, ...input }) =>
    actionId !== undefined
      ? invokeIdentified<unknown>("evaluate", { tabId, ...input }, actionId).pipe(
          Effect.map((response) =>
            "receipt" in response ? response.receipt : { value: response.result ?? null },
          ),
        )
      : invoke<unknown>("evaluate", input, undefined, tabId).pipe(
          Effect.map(({ result, toolIcon }) => ({
            value: result ?? null,
            ...(toolIcon ? { toolIcon } : {}),
          })),
        ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<object>("waitFor", input, input.timeoutMs),
  ),
  preview_recording_start: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}).pipe(
      Effect.map((status) => ({ ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES })),
    ),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { tabId, ...operationInput } = input;
      const response = yield* invoke<unknown>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );
      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);
      return { ...artifact, ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}) };
    }),
  ),
  preview_save_download: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewSavedDownload>("saveDownload", input),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
