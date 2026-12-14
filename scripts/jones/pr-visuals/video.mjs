import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { computeFileSha256 } from "./manifest.mjs";

// GitHub rejects a video over 10 MiB; the safe cap keeps headroom for transport overhead.
export const MAX_GITHUB_VIDEO_BYTES = 10_000_000;
export const HARD_GITHUB_VIDEO_BYTES = 10_485_760;

const MP4_BRANDS = new Set(["isom", "iso2", "mp41", "mp42", "avc1", "M4V "]);
const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 10 * 60_000;
const EXEC_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ERROR_TAIL_CHARACTERS = 400;
// yuv420p needs even dimensions, and a recorded viewport can be odd.
const EVEN_DIMENSIONS_FILTER = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

function defaultExecFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: EXEC_MAX_BUFFER_BYTES, ...options },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function outputText(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function stdoutOf(result) {
  return typeof result === "string" || Buffer.isBuffer(result)
    ? outputText(result)
    : outputText(result?.stdout);
}

function errorTail(error) {
  const text = outputText(error?.stderr).trim() || String(error?.message ?? error);
  return text.length > ERROR_TAIL_CHARACTERS ? text.slice(-ERROR_TAIL_CHARACTERS) : text;
}

async function lstatOrNull(target) {
  try {
    return await NodeFSP.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function failure(code, error) {
  return { ok: false, error, code };
}

function clampMaxBytes(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive integer.");
  }
  return Math.min(maxBytes, HARD_GITHUB_VIDEO_BYTES);
}

/**
 * True when ffprobe's container tags carry an ISO MP4 brand. ffprobe reports
 * the same `mov,mp4` format name for QuickTime, so the brand is what tells an
 * MP4 GitHub plays from a QuickTime-only `.mov`.
 */
export function isValidMp4Brand(formatTags) {
  if (formatTags === null || typeof formatTags !== "object") return false;
  const major = formatTags.major_brand;
  if (typeof major === "string" && major.length > 0) {
    const padded = major.length < 4 ? major.padEnd(4, " ") : major;
    if (MP4_BRANDS.has(padded)) return true;
  }
  const compatible = formatTags.compatible_brands;
  if (typeof compatible === "string") {
    for (let offset = 0; offset + 4 <= compatible.length; offset += 4) {
      if (MP4_BRANDS.has(compatible.slice(offset, offset + 4))) return true;
    }
  }
  return false;
}

function parseDurationMs(...candidates) {
  for (const candidate of candidates) {
    const seconds = Number(candidate);
    if (!Number.isFinite(seconds)) continue;
    const milliseconds = Math.round(seconds * 1000);
    if (milliseconds > 0) return milliseconds;
  }
  return null;
}

function pickVideoStream(streams) {
  const videoStreams = (Array.isArray(streams) ? streams : []).filter(
    (stream) => stream?.codec_type === "video" && stream?.disposition?.attached_pic !== 1,
  );
  return videoStreams.find((stream) => stream.codec_name === "h264") ?? videoStreams[0] ?? null;
}

/**
 * Validates that a file is an MP4 GitHub will play: a regular file within the
 * size cap, an MP4 container brand, and a decodable H.264 video stream with a
 * positive size and duration. Never throws for a bad file; it returns why.
 */
export async function probeVideoMp4(filePath, options = {}) {
  const limit = clampMaxBytes(options.maxBytes ?? MAX_GITHUB_VIDEO_BYTES);
  const execFile = options.execFile ?? defaultExecFile;

  const info = await lstatOrNull(filePath);
  if (info === null) return failure("VIDEO_MISSING", `No video exists at ${filePath}.`);
  if (info.isSymbolicLink()) {
    return failure("VIDEO_SYMLINK", `${filePath} is a symlink; only a regular file is accepted.`);
  }
  if (!info.isFile()) return failure("VIDEO_NOT_FILE", `${filePath} is not a regular file.`);
  if (info.size < 1) return failure("VIDEO_EMPTY", `${filePath} is empty.`);
  if (info.size > limit) {
    return failure(
      "VIDEO_TOO_LARGE",
      `${NodePath.basename(filePath)} is ${info.size} bytes, over the ${limit} byte limit.`,
    );
  }

  let stdout;
  try {
    stdout = stdoutOf(
      await execFile(
        "ffprobe",
        ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
        { timeout: FFPROBE_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES },
      ),
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      return failure("FFPROBE_MISSING", "ffprobe is not installed or not on PATH.");
    }
    return failure(
      "FFPROBE_FAILED",
      `ffprobe could not read ${NodePath.basename(filePath)}: ${errorTail(error)}`,
    );
  }

  let probe;
  try {
    probe = JSON.parse(stdout);
  } catch (error) {
    return failure(
      "FFPROBE_BAD_OUTPUT",
      `ffprobe printed output that is not JSON: ${errorTail(error)}`,
    );
  }

  const format = probe?.format;
  const formatNames = String(format?.format_name ?? "").split(",");
  if (!formatNames.includes("mp4")) {
    return failure(
      "VIDEO_NOT_MP4",
      `The container is ${format?.format_name ?? "unknown"}, not MP4.`,
    );
  }
  if (!isValidMp4Brand(format?.tags)) {
    return failure(
      "VIDEO_BAD_BRAND",
      `The container brand is ${format?.tags?.major_brand ?? "unknown"}, which is QuickTime or unknown rather than an ISO MP4 brand.`,
    );
  }

  const stream = pickVideoStream(probe?.streams);
  if (stream === null) return failure("VIDEO_NO_STREAM", "The file has no video stream.");
  if (stream.codec_name !== "h264") {
    return failure(
      "VIDEO_NOT_H264",
      `The video codec is ${stream.codec_name ?? "unknown"}, not h264.`,
    );
  }
  if (
    !Number.isInteger(stream.width) ||
    !Number.isInteger(stream.height) ||
    stream.width < 1 ||
    stream.height < 1
  ) {
    return failure("VIDEO_BAD_DIMENSIONS", "The video stream has no positive width and height.");
  }
  const durationMs = parseDurationMs(stream.duration, format?.duration);
  if (durationMs === null) {
    return failure("VIDEO_NO_DURATION", "The video has no positive duration.");
  }

  return {
    ok: true,
    mediaType: "video/mp4",
    codec: "h264",
    width: stream.width,
    height: stream.height,
    durationMs,
    bytes: info.size,
    sha256: await computeFileSha256(filePath),
  };
}

function videoFromProbe(probe) {
  return {
    sha256: probe.sha256,
    bytes: probe.bytes,
    width: probe.width,
    height: probe.height,
    mediaType: probe.mediaType,
    codec: probe.codec,
    durationMs: probe.durationMs,
  };
}

function omitted(omittedReason) {
  return { ok: false, omittedReason };
}

function temporaryPathFor(outPath) {
  const directory = NodePath.dirname(outPath);
  const stem = NodePath.basename(outPath).replace(/\.mp4$/i, "");
  return NodePath.join(directory, `.${stem}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp.mp4`);
}

async function transcodeToTemporary({ inputPath, tempPath, execFile }) {
  try {
    await execFile(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "24",
        "-pix_fmt",
        "yuv420p",
        "-vf",
        EVEN_DIMENSIONS_FILTER,
        "-movflags",
        "+faststart",
        "-an",
        tempPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER_BYTES },
    );
    return null;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return "ffmpeg is not installed or not on PATH, so the recording was not converted to MP4.";
    }
    return `ffmpeg could not convert the recording to MP4: ${errorTail(error)}`;
  }
}

// Only a readable file with the wrong shape is worth a transcode; a file ffprobe
// cannot read at all would fail ffmpeg the same way.
const TRANSCODABLE_PROBE_CODES = new Set([
  "VIDEO_TOO_LARGE",
  "VIDEO_NOT_MP4",
  "VIDEO_BAD_BRAND",
  "VIDEO_NOT_H264",
  "VIDEO_NO_STREAM",
  "VIDEO_BAD_DIMENSIONS",
  "VIDEO_NO_DURATION",
]);

/**
 * Produces an H.264 MP4 at `outPath` from a recording, copying a valid MP4 or
 * transcoding anything else with ffmpeg. Video is optional evidence, so every
 * problem comes back as `{ ok: false, omittedReason }` with no partial file.
 */
export async function prepareMp4Recording({
  inputPath,
  outPath,
  maxBytes = MAX_GITHUB_VIDEO_BYTES,
  execFile = defaultExecFile,
}) {
  const limit = clampMaxBytes(maxBytes);
  const input = await lstatOrNull(inputPath);
  if (input === null) return omitted(`No recording exists at ${inputPath}.`);
  if (input.isSymbolicLink() || !input.isFile()) {
    return omitted(`${inputPath} is not a regular file, so the recording was skipped.`);
  }

  await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
  const tempPath = temporaryPathFor(outPath);
  try {
    if (NodePath.extname(inputPath).toLowerCase() === ".mp4") {
      const direct = await probeVideoMp4(inputPath, { maxBytes: limit, execFile });
      if (direct.ok) {
        if (NodePath.resolve(inputPath) !== NodePath.resolve(outPath)) {
          await NodeFSP.copyFile(inputPath, tempPath);
          if ((await computeFileSha256(tempPath)) !== direct.sha256) {
            return omitted("The copied MP4 did not match the recording it was copied from.");
          }
          await NodeFSP.rename(tempPath, outPath);
        }
        return { ok: true, video: videoFromProbe(direct) };
      }
      if (!TRANSCODABLE_PROBE_CODES.has(direct.code)) return omitted(direct.error);
    }

    const conversionProblem = await transcodeToTemporary({ inputPath, tempPath, execFile });
    if (conversionProblem !== null) return omitted(conversionProblem);

    const converted = await probeVideoMp4(tempPath, { maxBytes: limit, execFile });
    if (!converted.ok) {
      return omitted(`The converted MP4 is not usable: ${converted.error}`);
    }
    await NodeFSP.rename(tempPath, outPath);
    return { ok: true, video: videoFromProbe(converted) };
  } catch (error) {
    return omitted(`The recording could not be prepared: ${errorTail(error)}`);
  } finally {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}
