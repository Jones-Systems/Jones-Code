import { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type {
  ThreadAttachmentForwardingUpload,
} from "@t3tools/contracts/jones/threadAttachmentForwarding";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as Upload from "../../assets/AttachmentUpload.ts";
import * as ServerConfig from "../../config.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";

const name = "forwarded-attachments.bin";
const headerLimit = 16 * 1024;
const maxBundleBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
export interface ForwardedAttachmentMetadata {
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}
const Manifest = Schema.fromJsonString(
  Schema.Array(AttachmentCreateUploadUrlInput).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
);
const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const encodeManifest = Schema.encodeUnknownEffect(Manifest);

export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const missingBytes = () => invalid("The forwarded attachment bytes are missing or invalid.");

export const readBytes = Effect.fn("ThreadAttachmentForwarding.readBytes")(function* (
  filePath: string,
  limit: number,
  expectedSize?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(filePath, { noFollow: true }).pipe(Effect.mapError(missingBytes));
  const info = yield* file.stat.pipe(Effect.mapError(missingBytes));
  const size = Number(info.size);
  if (
    info.type !== "File" ||
    size < 1 ||
    size > limit ||
    (expectedSize !== undefined && size !== expectedSize)
  )
    return yield* missingBytes();
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const read = yield* file.read(bytes.subarray(offset)).pipe(Effect.mapError(missingBytes));
    if (read === 0) return yield* missingBytes();
    offset += read;
  }
  if ((yield* file.read(new Uint8Array(1)).pipe(Effect.mapError(missingBytes))) !== 0)
    return yield* missingBytes();
  return bytes;
}, Effect.scoped);

const pendingId = Effect.fn("ThreadAttachmentForwarding.bundleId")(function* (
  scope: McpInvocationScope,
  input: ThreadAttachmentForwardingUpload,
) {
  const client = scope.client;
  const origin = client?.remoteOrigin;
  if (
    !client?.linked ||
    client.access === "read-only" ||
    !origin ||
    origin.linkSessionId !== client.sessionId ||
    scope.thread !== undefined ||
    input.clientRequestId.length === 0 ||
    input.forwardedAttachments.some(
      ({ sourceEnvironmentId }) =>
        sourceEnvironmentId !== undefined && sourceEnvironmentId !== origin.environmentId,
    )
  )
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Forwarded uploads require an authenticated linked origin and source references from that environment.",
    });

  // A stable, unguessable slot scoped to the authenticated link and exact source references.
  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(
      canonicalJson([
        "jones.thread-attachment-bundle/v1",
        client.sessionId,
        origin.environmentId,
        origin.thread?.threadId ?? null,
        input.threadId,
        input.clientRequestId,
        input.forwardedAttachments,
      ]),
    )
    .pipe(Effect.mapError(() => invalid("Unable to authorize the forwarded upload.")));
  const hash = Buffer.from(signature, "base64url").toString("hex").slice(0, 32);
  return `pending-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}-bin`;
});

export const issueUpload = Effect.fn("ThreadAttachmentForwarding.issueUpload")(function* (
  scope: McpInvocationScope,
  input: ThreadAttachmentForwardingUpload,
  upload: AttachmentCreateUploadUrlInput,
) {
  if (
    upload.type !== "file" ||
    upload.name !== name ||
    upload.mimeType !== "application/octet-stream"
  )
    return yield* invalid("Invalid linked attachment bundle upload metadata.");
  const attachmentId = yield* pendingId(scope, input);
  return yield* Upload.issueAttachmentUploadUrl(upload, attachmentId).pipe(
    Effect.mapError(() => invalid("Unable to sign the forwarded upload URL.")),
  );
});

export const discardUpload = Effect.fn("ThreadAttachmentForwarding.discardUpload")(function* (
  scope: McpInvocationScope,
  input: ThreadAttachmentForwardingUpload,
  attachmentId: string,
) {
  if ((yield* pendingId(scope, input)) !== attachmentId)
    return yield* invalid("The upload does not belong to this linked send.");
  yield* Upload.deletePendingAttachment(attachmentId);
});

export const isForwardingUploadOperation = (operation: string, params: Record<string, unknown>) =>
  (operation === "t3_attachment_prepare_upload" || operation === "t3_attachment_discard") &&
  params.forwardedSend !== undefined;

export const uploadMetadata = (sizeBytes: number) => ({
  type: "file" as const,
  name,
  mimeType: "application/octet-stream",
  sizeBytes,
});

export const pack = Effect.fn("ThreadAttachmentForwarding.pack")(function* (
  sources: ReadonlyArray<{
    readonly path: string;
    readonly attachment: ForwardedAttachmentMetadata;
  }>,
) {
  const metadata = sources.map(({ attachment: { type, name, mimeType, sizeBytes } }) => ({
    type,
    name,
    mimeType: mimeType.toLowerCase(),
    sizeBytes,
  }));
  const encoded = yield* encodeManifest(metadata).pipe(
    Effect.mapError(() =>
      invalid("A forwarded attachment has metadata the linked upload route does not support."),
    ),
  );
  const header = Buffer.from(encoded, "utf8");
  const length = 4 + header.length + metadata.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (length > maxBundleBytes || header.length > headerLimit)
    return yield* invalid(
      "Linked attachment forwarding supports up to 50 MiB including metadata. Send fewer or smaller attachments.",
    );
  const bundle = Buffer.alloc(length);
  bundle.writeUInt32BE(header.length);
  header.copy(bundle, 4);
  let offset = 4 + header.length;
  for (const { path, attachment } of sources) {
    const bytes = yield* readBytes(path, maxBundleBytes, attachment.sizeBytes);
    bundle.set(bytes, offset);
    offset += bytes.length;
  }
  return bundle;
});

export const read = Effect.fn("ThreadAttachmentForwarding.readBundle")(function* (
  scope: McpInvocationScope,
  input: ThreadAttachmentForwardingUpload,
) {
  const attachmentId = yield* pendingId(scope, input);
  const config = yield* ServerConfig.ServerConfig;
  const path = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${attachmentId}.bin`,
  });
  if (path === null) return yield* missingBytes();
  const data = yield* readBytes(path, maxBundleBytes);
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 5) return yield* missingBytes();
  const length = bytes.readUInt32BE();
  let offset = 4 + length;
  if (length > headerLimit || offset > bytes.length) return yield* missingBytes();
  const metadata = yield* decodeManifest(bytes.toString("utf8", 4, offset)).pipe(
    Effect.mapError(missingBytes),
  );
  if (
    metadata.length !== input.forwardedAttachments.length ||
    offset + metadata.reduce((sum, file) => sum + file.sizeBytes, 0) !== bytes.length
  )
    return yield* missingBytes();
  const sources = metadata.map((file) => {
    const attachment: ForwardedAttachmentMetadata = { ...file, type: file.type ?? "image" };
    const content = bytes.subarray(offset, offset + file.sizeBytes);
    offset += file.sizeBytes;
    return { attachment, bytes: content };
  });
  return { attachmentId, sources };
});
