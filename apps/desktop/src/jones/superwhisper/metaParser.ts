// oxlint-disable effecttsgo/node-builtin-import -- Secure reads require O_NOFOLLOW, O_NONBLOCK, and descriptor identity checks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { SuperwhisperModeProfile } from "@t3tools/contracts/jones/superwhisper";

const MAX_META_BYTES = 1_048_576;

type ReadFailureKind = "missing" | "invalid" | "transient";
type FileRead =
  | { readonly kind: "ready"; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly kind: "transient"; readonly confirmedFile?: boolean }
  | { readonly kind: "missing" | "invalid" };
type SafeStats =
  | { readonly kind: "ready"; readonly stats: NodeFS.Stats }
  | { readonly kind: ReadFailureKind };

function fsFailure(error: unknown): ReadFailureKind {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  switch (code) {
    case "ENOENT":
      return "missing";
    case "EACCES":
    case "EPERM":
    case "ELOOP":
    case "EISDIR":
    case "ENOTDIR":
      return "invalid";
    default:
      return "transient";
  }
}

export async function readPathStats(filePath: string): Promise<SafeStats> {
  try {
    return { kind: "ready", stats: await NodeFSP.lstat(filePath) };
  } catch (error) {
    return { kind: fsFailure(error) };
  }
}

export function sameFile(left: NodeFS.Stats, right: NodeFS.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

export async function readRegularFileSafe(filePath: string, maxBytes: number): Promise<FileRead> {
  const pathStats = await readPathStats(filePath);
  if (pathStats.kind !== "ready") return pathStats;
  if (!pathStats.stats.isFile() || pathStats.stats.size > maxBytes) return { kind: "invalid" };

  let handle: NodeFSP.FileHandle | undefined;
  try {
    // The identity check also covers platforms without O_NOFOLLOW. Nonblocking
    // open keeps a regular-file-to-FIFO replacement from hanging the watcher.
    handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes) return { kind: "invalid" };
    if (!sameFile(pathStats.stats, before)) return { kind: "transient", confirmedFile: true };

    const buffer = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size > maxBytes || offset > maxBytes) return { kind: "invalid" };
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    ) {
      return { kind: "transient", confirmedFile: true };
    }
    const latest = await readPathStats(filePath);
    if (
      latest.kind !== "ready" ||
      !sameFile(after, latest.stats) ||
      latest.stats.mtimeMs !== after.mtimeMs ||
      latest.stats.ctimeMs !== after.ctimeMs
    ) {
      return { kind: "transient", confirmedFile: true };
    }
    return { kind: "ready", bytes: buffer.subarray(0, offset), mtimeMs: after.mtimeMs };
  } catch (error) {
    const kind = fsFailure(error);
    return kind === "transient" ? { kind, confirmedFile: true } : { kind };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function trimmedString(value: unknown): string | null {
  return (typeof value === "string" && value.trim()) || null;
}

export function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface WavStats {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

interface RecordingMetadata {
  readonly rawResult: string | null;
  readonly result: string | null;
  readonly llmResult: string | null;
  readonly hasExplicitEmptyTranscript: boolean;
  readonly languageModelName: string | null;
  readonly modeName: string | null;
  readonly modelName: string | null;
  // Superwhisper 2.18.5 stores duration in milliseconds (6420 for 6.42 seconds).
  readonly duration: number | null;
  readonly datetime: string | null;
  readonly processingTime: number | null;
  /** Untrusted word timing, checked by `recordingTimeline`. */
  readonly segments: unknown;
}

interface RecordingFiles {
  readonly hasRecordingFiles: boolean;
  readonly hasInvalidRecordingFile: boolean;
  readonly bothMissing: boolean;
  readonly wavStats: WavStats | null;
  readonly metaSha256: string | null;
  readonly metaMtimeMs: number | null;
  readonly wavObserved: boolean;
  readonly metaObserved: boolean;
}

type RecordingRead =
  | (RecordingFiles & { readonly kind: ReadFailureKind })
  | (RecordingFiles & { readonly kind: "ready"; readonly metadata: RecordingMetadata });

export async function readRecordingFiles(folderPath: string): Promise<RecordingRead> {
  const [wav, meta] = await Promise.all([
    readPathStats(NodePath.join(folderPath, "output.wav")),
    readRegularFileSafe(NodePath.join(folderPath, "meta.json"), MAX_META_BYTES),
  ]);
  const wavStats =
    wav.kind === "ready" && wav.stats.isFile()
      ? { size: wav.stats.size, mtimeMs: wav.stats.mtimeMs, ino: wav.stats.ino }
      : null;
  const files = {
    hasRecordingFiles:
      wavStats !== null ||
      meta.kind === "ready" ||
      (meta.kind === "transient" && meta.confirmedFile === true),
    hasInvalidRecordingFile:
      meta.kind === "invalid" ||
      wav.kind === "invalid" ||
      (wav.kind === "ready" && !wav.stats.isFile()),
    bothMissing: wav.kind === "missing" && meta.kind === "missing",
    wavStats,
    wavObserved: wav.kind === "ready" || wav.kind === "missing",
    metaObserved: meta.kind === "ready" || meta.kind === "missing",
    metaMtimeMs: meta.kind === "ready" ? meta.mtimeMs : null,
    metaSha256:
      meta.kind === "ready"
        ? NodeCrypto.createHash("sha256").update(meta.bytes).digest("hex")
        : null,
  };

  if (meta.kind !== "ready") return { ...files, kind: meta.kind };
  if (!files.wavObserved) return { ...files, kind: "transient" };

  let data: Record<string, unknown> | null;
  try {
    data = jsonObject(JSON.parse(meta.bytes.toString("utf8")));
  } catch (error) {
    if (error instanceof SyntaxError) return { ...files, kind: "transient" };
    throw error;
  }
  if (data === null) return { ...files, kind: "invalid" };

  const rawResult = trimmedString(data.rawResult);
  const result = trimmedString(data.result);
  const llmResult = trimmedString(data.llmResult);
  const duration = finiteNumber(data.duration);
  const processingTime = finiteNumber(data.processingTime);
  const hasExplicitEmptyTranscript =
    rawResult === null &&
    result === null &&
    llmResult === null &&
    typeof data.rawResult === "string" &&
    (data.result === undefined || typeof data.result === "string") &&
    (data.llmResult === undefined || typeof data.llmResult === "string") &&
    duration !== null &&
    duration > 0 &&
    processingTime !== null &&
    processingTime > 0;

  return {
    ...files,
    kind: "ready",
    metadata: {
      rawResult,
      result,
      llmResult,
      hasExplicitEmptyTranscript,
      languageModelName: trimmedString(data.languageModelName),
      modeName: trimmedString(data.modeName),
      modelName: trimmedString(data.modelName),
      duration,
      datetime: trimmedString(data.datetime),
      processingTime,
      segments: data.segments,
    },
  };
}

interface ModeOptions {
  readonly modeProfile: SuperwhisperModeProfile;
  readonly modeHints: ReadonlyMap<string, boolean>;
}

function expectsLlm(metadata: RecordingMetadata, { modeProfile, modeHints }: ModeOptions): boolean {
  if (modeProfile !== "auto") return modeProfile === "formatted";
  const mode = metadata.modeName?.toLowerCase();
  const hint = mode === undefined ? undefined : modeHints.get(mode);
  if (hint !== undefined) return hint;
  if (metadata.languageModelName !== null || metadata.llmResult !== null) return true;
  if (mode === "voice") return false;
  return (
    metadata.rawResult === null || metadata.result === null || metadata.processingTime === null
  );
}

export function assessRecording(files: RecordingRead, options: ModeOptions) {
  if (files.kind !== "ready") return files;
  const { metadata } = files;
  const expectsLlmPostProcessing = expectsLlm(metadata, options);
  const text = expectsLlmPostProcessing
    ? metadata.llmResult
    : (metadata.result ?? metadata.rawResult);
  const completion =
    metadata.rawResult !== null && text !== null
      ? { text, rawText: metadata.rawResult, usedLlmResult: expectsLlmPostProcessing }
      : metadata.hasExplicitEmptyTranscript
        ? { text: "", rawText: "", usedLlmResult: false }
        : null;
  return {
    ...files,
    expectsLlmPostProcessing,
    completion,
  };
}

export async function inspectRecordingFolder(folderPath: string, options: ModeOptions) {
  return assessRecording(await readRecordingFiles(folderPath), options);
}
