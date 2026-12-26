import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ForwardedThreadAttachments } from "@t3tools/contracts/jones/threadAttachmentForwarding";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as Upload from "../../assets/AttachmentUpload.ts";
import * as ServerConfig from "../../config.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import { readThread } from "../../mcp/threadAccess.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Intake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";
import * as Bundle from "./threadAttachmentBundle.ts";

const decodeRefs = Schema.decodeUnknownEffect(ForwardedThreadAttachments);

const { invalid, readBytes } = Bundle;

const missingBytes = () => invalid("The forwarded attachment bytes are missing or invalid.");

export const readSources = Effect.fn("ThreadAttachmentForwarding.readSources")(function* (
  scope: Invocation.McpInvocationScope,
  requested: ForwardedThreadAttachments,
) {
  const refs = yield* decodeRefs(requested).pipe(
    Effect.mapError(() => invalid("Expected 1 to 8 valid forwarded attachment references.")),
  );
  if (
    scope.client?.linked === true ||
    refs.some(
      (ref) =>
        ref.sourceEnvironmentId !== undefined && ref.sourceEnvironmentId !== scope.environmentId,
    )
  )
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Forwarded attachments must come from the calling environment.",
    });
  if (
    new Set(
      refs.map(({ sourceThreadId, sourceMessageId, attachmentId }) =>
        canonicalJson([sourceThreadId, sourceMessageId, attachmentId]),
      ),
    ).size !== refs.length
  )
    return yield* invalid("Duplicate forwarded attachment references are not allowed.");

  const config = yield* ServerConfig.ServerConfig;
  // Use the MCP thread read authorization and exact message selection before accessing any file.
  const sources = yield* Effect.forEach(refs, (ref) =>
    Effect.gen(function* () {
      const { projection } = yield* readThread(ref.sourceThreadId, ["messages"], {
        messageIds: [ref.sourceMessageId],
      });
      const attachment = projection.messages
        .find((message) => message.id === ref.sourceMessageId)
        ?.attachments.find(({ id }) => id === ref.attachmentId);
      if (attachment === undefined || (attachment.type !== "image" && attachment.type !== "file"))
        return yield* invalid(
          "The named source message does not own a supported attachment with that ID.",
        );
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (path === null) return yield* missingBytes();
      // The original screenshot's workspace/source metadata does not travel with the copy.
      const { name, mimeType, sizeBytes } = attachment;
      const metadata: Bundle.ForwardedAttachmentMetadata = {
        type: attachment.type,
        name,
        mimeType,
        sizeBytes,
      };
      return { path, attachment: metadata };
    }).pipe(Effect.provideService(Invocation.McpInvocationContext, scope)),
  );
  const limit = getProviderAttachmentLimitError(sources.map(({ attachment }) => attachment));
  if (limit !== undefined) return yield* invalid(limit);
  return sources;
});

type ThreadSend = Threads.ThreadManagementService["Service"]["sendToThread"];
type SendInput = Parameters<ThreadSend>[0];
type Send = (
  input: SendInput,
) => Effect.Effect<
  Effect.Success<ReturnType<ThreadSend>>,
  Effect.Error<ReturnType<ThreadSend>> | OrchestratorMcpFailure
>;

export class ThreadAttachmentForwarding extends Context.Service<
  ThreadAttachmentForwarding,
  {
    readonly send: (
      scope: Invocation.McpInvocationScope,
      input: OrchestratorMcpThreadSendInput,
      message: SendInput,
    ) => ReturnType<Send>;
  }
>()("t3/jones/mcp/ThreadAttachmentForwarding") {}

const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const lanes = yield* KeyedLock.make<SendInput["commandId"]>();
  // Upstream keeps its claim-then-send private. A non-retryable send is exactly that path;
  // this service owns its own receipt check and per-command lane below.
  const sendAttachments = yield* Intake.makeAttachmentSender;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof sendAttachments>>
    | Effect.Services<ReturnType<typeof readSources>>
    | Effect.Services<ReturnType<typeof Bundle.read>>
    | Effect.Services<ReturnType<typeof Upload.storeAttachmentUpload>>
  >();
  const signer = yield* AssetSigner.AssetSigner;
  const sendClaimed = (input: SendInput) =>
    sendAttachments({ ...input, retryable: false }).pipe(
      // Only a retryable send can answer with the stored run alone.
      Effect.filterOrElse(
        (result): result is Threads.ThreadManagementSendResult => "dispatch" in result,
        () => Effect.die(new Error("A non-retryable attachment send returned no dispatch.")),
      ),
      Effect.provide(context),
      Effect.mapError((error) =>
        error._tag === "AttachmentClaimError" || error._tag === "AttachmentSendConflictError"
          ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message })
          : error,
      ),
    );

  const send: ThreadAttachmentForwarding["Service"]["send"] = Effect.fn(
    "ThreadAttachmentForwarding.send",
  )(function* (scope, input, message) {
    const { commandId } = message;
    const refs = input.forwardedAttachments;
    if (refs === undefined) return yield* threads.sendToThread(message);
    return yield* lanes.withLock(
      commandId,
      Effect.gen(function* () {
        // The stored dispatch already owns its files. A retry never reopens a source or stages an upload.
        if (yield* threads.hasReceipt(commandId)) return yield* threads.sendToThread(message);

        if (input.expectedThreadCreatedAt !== undefined) {
          const thread = yield* threads
            .getThreadShell(input.threadId)
            .pipe(Effect.mapError(missingBytes));
          if (
            thread === null ||
            thread.deletedAt !== null ||
            DateTime.formatIso(thread.createdAt) !== input.expectedThreadCreatedAt
          )
            return yield* invalid("The target thread no longer matches expectedThreadCreatedAt.");
        }

        return yield* Effect.scoped(
          Effect.gen(function* () {
            const bundle =
              scope.client?.linked === true
                ? yield* Bundle.read(scope, {
                    ...input,
                    clientRequestId: input.clientRequestId ?? "",
                    forwardedAttachments: refs,
                  }).pipe(
                    Effect.provide(context),
                    Effect.provideService(AssetSigner.AssetSigner, signer),
                  )
                : undefined;
            if (bundle !== undefined) {
              yield* Effect.addFinalizer(() =>
                Upload.deletePendingAttachment(bundle.attachmentId).pipe(Effect.provide(context)),
              );
            }
            const sources =
              bundle?.sources ?? (yield* readSources(scope, refs).pipe(Effect.provide(context)));
            const attachments = yield* Effect.forEach(sources, (source) =>
              Effect.gen(function* () {
                const { type, name, mimeType, sizeBytes } = source.attachment;
                const bytes =
                  "bytes" in source
                    ? source.bytes
                    : yield* readBytes(
                        source.path,
                        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
                        sizeBytes,
                      ).pipe(Effect.provide(context));
                const attachmentId = createPendingAttachmentId(
                  type === "file" ? attachmentFileExtension(name) : undefined,
                );
                yield* Effect.addFinalizer(() =>
                  Upload.deletePendingAttachment(attachmentId).pipe(Effect.provide(context)),
                );
                const now = yield* Clock.currentTimeMillis;
                const stored = yield* Upload.storeAttachmentUpload(
                  {
                    version: 1,
                    kind: "attachment-upload",
                    attachmentId,
                    type,
                    name,
                    mimeType,
                    sizeBytes,
                    expiresAt: now,
                  },
                  bytes,
                ).pipe(Effect.uninterruptible, Effect.provide(context));
                if (!stored.ok) return yield* invalid("Unable to stage the forwarded attachment.");
                return { type, name, mimeType, sizeBytes, id: ChatAttachmentId.make(attachmentId) };
              }),
            );
            return yield* sendClaimed({ ...message, attachments });
          }),
        );
      }),
    );
  });
  return ThreadAttachmentForwarding.of({ send });
});

export const layer = Layer.effect(ThreadAttachmentForwarding, make);
