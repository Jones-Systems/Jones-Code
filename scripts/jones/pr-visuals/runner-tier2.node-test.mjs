import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import pngjs from "pngjs";

import { computeFileSha256, validateManifest } from "./manifest.mjs";
import {
  Tier2CaptureError,
  evaluateTier2Outcome,
  parseE2eReport,
  runTier2Capture,
} from "./runner-tier2.mjs";
import {
  HARD_GITHUB_VIDEO_BYTES,
  MAX_GITHUB_VIDEO_BYTES,
  isValidMp4Brand,
  prepareMp4Recording,
  probeVideoMp4,
} from "./video.mjs";

const { PNG } = pngjs;

const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-visuals-tier2-test-"));
NodeTest.after(() => {
  NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
});

const SCENARIO_FILE = "scenarios/demo.e2e.ts";
const RESULTS_DIR = NodePath.join(scratchRoot, "results-unused");

function makeDir(name) {
  return NodeFS.mkdtempSync(NodePath.join(scratchRoot, `${name}-`));
}

function writeText(filePath, text) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, text);
}

function writeSparse(filePath, bytes) {
  writeText(filePath, "");
  NodeFS.truncateSync(filePath, bytes);
}

function enoent(command) {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
}

function flagValue(args, flag) {
  return args[args.indexOf(flag) + 1];
}

function probeJson({
  formatName = "mov,mp4,m4a,3gp,3g2,mj2",
  majorBrand = "isom",
  compatibleBrands = "isomiso2avc1mp41",
  codec = "h264",
  width = 1280,
  height = 800,
  streamDuration = "2.500000",
  formatDuration = "2.510000",
} = {}) {
  return JSON.stringify({
    streams: [
      { index: 0, codec_name: codec, codec_type: "video", width, height, duration: streamDuration },
    ],
    format: {
      format_name: formatName,
      duration: formatDuration,
      tags: { major_brand: majorBrand, compatible_brands: compatibleBrands },
    },
  });
}

function recordingExec(handlers) {
  const calls = [];
  const execFile = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], options });
    const handler = handlers[command];
    if (handler === undefined) throw enoent(command);
    return handler(args, options);
  };
  return { execFile, calls };
}

const NO_OUTPUT = Object.freeze({ stdout: "", stderr: "" });

NodeTest.test("isValidMp4Brand accepts ISO MP4 brands and rejects QuickTime-only tags", () => {
  NodeAssert.equal(isValidMp4Brand({ major_brand: "isom" }), true);
  NodeAssert.equal(isValidMp4Brand({ major_brand: "mp42", compatible_brands: "mp42" }), true);
  NodeAssert.equal(isValidMp4Brand({ major_brand: "M4V " }), true);
  NodeAssert.equal(isValidMp4Brand({ major_brand: "qt  ", compatible_brands: "qt  mp42" }), true);
  NodeAssert.equal(isValidMp4Brand({ major_brand: "qt  ", compatible_brands: "qt  " }), false);
  NodeAssert.equal(isValidMp4Brand({ major_brand: "3gp4" }), false);
  NodeAssert.equal(isValidMp4Brand({}), false);
  NodeAssert.equal(isValidMp4Brand(undefined), false);
});

NodeTest.test("the GitHub video limits keep a safe cap under the hard 10 MiB limit", () => {
  NodeAssert.equal(MAX_GITHUB_VIDEO_BYTES, 10_000_000);
  NodeAssert.equal(HARD_GITHUB_VIDEO_BYTES, 10_485_760);
  NodeAssert.ok(MAX_GITHUB_VIDEO_BYTES < HARD_GITHUB_VIDEO_BYTES);
});

NodeTest.test("probeVideoMp4 accepts an H.264 MP4 with an ISO brand", async () => {
  const file = NodePath.join(makeDir("probe-valid"), "valid.mp4");
  writeText(file, "x".repeat(2048));
  const { execFile, calls } = recordingExec({
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });

  const result = await probeVideoMp4(file, { execFile });

  NodeAssert.deepEqual(result, {
    ok: true,
    mediaType: "video/mp4",
    codec: "h264",
    width: 1280,
    height: 800,
    durationMs: 2500,
    bytes: 2048,
    sha256: await computeFileSha256(file),
  });
  NodeAssert.equal(calls.length, 1);
  NodeAssert.equal(calls[0].command, "ffprobe");
  NodeAssert.deepEqual(calls[0].args, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
});

NodeTest.test("probeVideoMp4 falls back to the container duration", async () => {
  const file = NodePath.join(makeDir("probe-duration"), "clip.mp4");
  writeText(file, "x".repeat(512));
  const { execFile } = recordingExec({
    ffprobe: async () => ({
      stdout: probeJson({ streamDuration: "N/A", formatDuration: "3.250000" }),
      stderr: "",
    }),
  });

  const result = await probeVideoMp4(file, { execFile });

  NodeAssert.equal(result.ok, true);
  NodeAssert.equal(result.durationMs, 3250);
});

NodeTest.test("probeVideoMp4 rejects a QuickTime-only brand", async () => {
  const file = NodePath.join(makeDir("probe-quicktime"), "recording.mov");
  writeText(file, "x".repeat(1024));
  const { execFile } = recordingExec({
    ffprobe: async () => ({
      stdout: probeJson({ majorBrand: "qt  ", compatibleBrands: "qt  " }),
      stderr: "",
    }),
  });

  const result = await probeVideoMp4(file, { execFile });

  NodeAssert.equal(result.ok, false);
  NodeAssert.equal(result.code, "VIDEO_BAD_BRAND");
  NodeAssert.match(result.error, /QuickTime/);
});

NodeTest.test("probeVideoMp4 rejects a non-H.264 codec and a non-MP4 container", async () => {
  const file = NodePath.join(makeDir("probe-codec"), "clip.mp4");
  writeText(file, "x".repeat(1024));
  const vp9 = recordingExec({
    ffprobe: async () => ({ stdout: probeJson({ codec: "vp9" }), stderr: "" }),
  });
  const webm = recordingExec({
    ffprobe: async () => ({
      stdout: probeJson({ formatName: "matroska,webm", majorBrand: undefined }),
      stderr: "",
    }),
  });

  const codecResult = await probeVideoMp4(file, { execFile: vp9.execFile });
  const containerResult = await probeVideoMp4(file, { execFile: webm.execFile });

  NodeAssert.equal(codecResult.ok, false);
  NodeAssert.equal(codecResult.code, "VIDEO_NOT_H264");
  NodeAssert.match(codecResult.error, /vp9/);
  NodeAssert.equal(containerResult.ok, false);
  NodeAssert.equal(containerResult.code, "VIDEO_NOT_MP4");
});

NodeTest.test("probeVideoMp4 rejects an oversized MP4 without running ffprobe", async () => {
  const directory = makeDir("probe-oversize");
  const oversized = NodePath.join(directory, "big.mp4");
  writeSparse(oversized, MAX_GITHUB_VIDEO_BYTES + 1);
  const beyondHard = NodePath.join(directory, "huge.mp4");
  writeSparse(beyondHard, HARD_GITHUB_VIDEO_BYTES + 1);
  const { execFile, calls } = recordingExec({
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });

  const result = await probeVideoMp4(oversized, { execFile });
  const clamped = await probeVideoMp4(beyondHard, {
    execFile,
    maxBytes: HARD_GITHUB_VIDEO_BYTES * 4,
  });

  NodeAssert.equal(result.ok, false);
  NodeAssert.equal(result.code, "VIDEO_TOO_LARGE");
  NodeAssert.equal(clamped.ok, false);
  NodeAssert.equal(clamped.code, "VIDEO_TOO_LARGE");
  NodeAssert.equal(calls.length, 0);
});

NodeTest.test("probeVideoMp4 rejects a missing, empty or symlinked file", async () => {
  const directory = makeDir("probe-files");
  const real = NodePath.join(directory, "real.mp4");
  writeText(real, "x".repeat(256));
  const link = NodePath.join(directory, "link.mp4");
  NodeFS.symlinkSync(real, link);
  const empty = NodePath.join(directory, "empty.mp4");
  writeText(empty, "");
  const { execFile, calls } = recordingExec({
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });

  const missing = await probeVideoMp4(NodePath.join(directory, "absent.mp4"), { execFile });
  const symlinked = await probeVideoMp4(link, { execFile });
  const zeroBytes = await probeVideoMp4(empty, { execFile });

  NodeAssert.equal(missing.code, "VIDEO_MISSING");
  NodeAssert.equal(symlinked.code, "VIDEO_SYMLINK");
  NodeAssert.equal(zeroBytes.code, "VIDEO_EMPTY");
  NodeAssert.equal(calls.length, 0);
});

NodeTest.test("probeVideoMp4 reports a missing ffprobe", async () => {
  const file = NodePath.join(makeDir("probe-missing-tool"), "clip.mp4");
  writeText(file, "x".repeat(256));
  const { execFile } = recordingExec({});

  const result = await probeVideoMp4(file, { execFile });

  NodeAssert.equal(result.ok, false);
  NodeAssert.equal(result.code, "FFPROBE_MISSING");
});

NodeTest.test("prepareMp4Recording transcodes a WebM and verifies it with ffprobe", async () => {
  const directory = makeDir("prepare-webm");
  const inputPath = NodePath.join(directory, "recording.webm");
  writeText(inputPath, "webm bytes");
  const outPath = NodePath.join(directory, "out", "final.mp4");
  const { execFile, calls } = recordingExec({
    ffmpeg: async (args) => {
      NodeFS.writeFileSync(args.at(-1), Buffer.alloc(4096, 7));
      return NO_OUTPUT;
    },
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });

  const result = await prepareMp4Recording({ inputPath, outPath, execFile });

  NodeAssert.equal(result.ok, true);
  NodeAssert.deepEqual(result.video, {
    sha256: await computeFileSha256(outPath),
    bytes: 4096,
    width: 1280,
    height: 800,
    mediaType: "video/mp4",
    codec: "h264",
    durationMs: 2500,
  });
  NodeAssert.deepEqual(
    calls.map((call) => call.command),
    ["ffmpeg", "ffprobe"],
  );
  const ffmpegArgs = calls[0].args;
  NodeAssert.equal(ffmpegArgs[ffmpegArgs.indexOf("-i") + 1], inputPath);
  NodeAssert.equal(flagValue(ffmpegArgs, "-c:v"), "libx264");
  NodeAssert.equal(flagValue(ffmpegArgs, "-pix_fmt"), "yuv420p");
  NodeAssert.equal(flagValue(ffmpegArgs, "-movflags"), "+faststart");
  NodeAssert.equal(flagValue(ffmpegArgs, "-crf"), "24");
  NodeAssert.equal(flagValue(ffmpegArgs, "-preset"), "veryfast");
  NodeAssert.ok(ffmpegArgs.includes("-an"));
  const temporaryPath = ffmpegArgs.at(-1);
  NodeAssert.notEqual(temporaryPath, outPath);
  NodeAssert.match(NodePath.basename(temporaryPath), /\.tmp\.mp4$/);
  NodeAssert.equal(calls[1].args.at(-1), temporaryPath);
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.dirname(outPath)), ["final.mp4"]);
});

NodeTest.test("prepareMp4Recording copies a valid H.264 MP4 without running ffmpeg", async () => {
  const directory = makeDir("prepare-mp4");
  const inputPath = NodePath.join(directory, "recording.mp4");
  writeText(inputPath, "already an mp4");
  const outPath = NodePath.join(directory, "out", "final.mp4");
  const { execFile, calls } = recordingExec({
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });

  const result = await prepareMp4Recording({ inputPath, outPath, execFile });

  NodeAssert.equal(result.ok, true);
  NodeAssert.equal(result.video.sha256, await computeFileSha256(inputPath));
  NodeAssert.equal(await computeFileSha256(outPath), result.video.sha256);
  NodeAssert.deepEqual(
    calls.map((call) => call.command),
    ["ffprobe"],
  );
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.dirname(outPath)), ["final.mp4"]);
});

NodeTest.test("prepareMp4Recording transcodes an MP4 that is not H.264", async () => {
  const directory = makeDir("prepare-vp9");
  const inputPath = NodePath.join(directory, "recording.mp4");
  writeText(inputPath, "vp9 in an mp4");
  const outPath = NodePath.join(directory, "final.mp4");
  let probeCount = 0;
  const { execFile, calls } = recordingExec({
    ffmpeg: async (args) => {
      NodeFS.writeFileSync(args.at(-1), Buffer.alloc(1024, 9));
      return NO_OUTPUT;
    },
    ffprobe: async () => {
      probeCount += 1;
      return { stdout: probeJson(probeCount === 1 ? { codec: "vp9" } : {}), stderr: "" };
    },
  });

  const result = await prepareMp4Recording({ inputPath, outPath, execFile });

  NodeAssert.equal(result.ok, true);
  NodeAssert.deepEqual(
    calls.map((call) => call.command),
    ["ffprobe", "ffmpeg", "ffprobe"],
  );
  NodeAssert.equal(result.video.bytes, 1024);
});

NodeTest.test("prepareMp4Recording omits the video when ffmpeg or ffprobe is missing", async () => {
  const directory = makeDir("prepare-missing-tools");
  const webm = NodePath.join(directory, "recording.webm");
  writeText(webm, "webm bytes");
  const mp4 = NodePath.join(directory, "recording.mp4");
  writeText(mp4, "mp4 bytes");
  const noFfmpeg = recordingExec({});
  const noFfprobe = recordingExec({});

  const withoutFfmpeg = await prepareMp4Recording({
    inputPath: webm,
    outPath: NodePath.join(directory, "a", "out.mp4"),
    execFile: noFfmpeg.execFile,
  });
  const withoutFfprobe = await prepareMp4Recording({
    inputPath: mp4,
    outPath: NodePath.join(directory, "b", "out.mp4"),
    execFile: noFfprobe.execFile,
  });

  NodeAssert.equal(withoutFfmpeg.ok, false);
  NodeAssert.match(withoutFfmpeg.omittedReason, /ffmpeg is not installed/);
  NodeAssert.deepEqual(
    noFfmpeg.calls.map((call) => call.command),
    ["ffmpeg"],
  );
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "a")), []);
  NodeAssert.equal(withoutFfprobe.ok, false);
  NodeAssert.match(withoutFfprobe.omittedReason, /ffprobe is not installed/);
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "b")), []);
});

NodeTest.test("prepareMp4Recording omits a transcode that is too large or fails", async () => {
  const directory = makeDir("prepare-failures");
  const inputPath = NodePath.join(directory, "recording.webm");
  writeText(inputPath, "webm bytes");
  const oversize = recordingExec({
    ffmpeg: async (args) => {
      NodeFS.writeFileSync(args.at(-1), Buffer.alloc(8192, 1));
      return NO_OUTPUT;
    },
    ffprobe: async () => ({ stdout: probeJson(), stderr: "" }),
  });
  const crashing = recordingExec({
    ffmpeg: async (args) => {
      NodeFS.writeFileSync(args.at(-1), Buffer.alloc(16, 1));
      throw Object.assign(new Error("ffmpeg exited"), { code: 1, stderr: "Invalid data found" });
    },
  });

  const tooLarge = await prepareMp4Recording({
    inputPath,
    outPath: NodePath.join(directory, "big", "out.mp4"),
    maxBytes: 4096,
    execFile: oversize.execFile,
  });
  const failed = await prepareMp4Recording({
    inputPath,
    outPath: NodePath.join(directory, "bad", "out.mp4"),
    execFile: crashing.execFile,
  });

  NodeAssert.equal(tooLarge.ok, false);
  NodeAssert.match(tooLarge.omittedReason, /over the 4096 byte limit/);
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "big")), []);
  NodeAssert.equal(failed.ok, false);
  NodeAssert.match(failed.omittedReason, /Invalid data found/);
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "bad")), []);
});

function screenshotSteps(labels) {
  const steps = [];
  const artifacts = [];
  labels.forEach((label, index) => {
    const id = `shot-${index + 1}`;
    const number = String(index + 1).padStart(3, "0");
    steps.push({ api: "app.screenshot", label, status: "passed", artifacts: [id] });
    artifacts.push({
      id,
      kind: "screenshot",
      path: `demo/attempt-1/screenshots/${number}-${label}.png`,
    });
  });
  return { steps, artifacts };
}

function reportFixture({
  labels = [],
  steps,
  artifacts,
  status = "passed",
  error,
  cleanup = "completed",
  expectedFailure = false,
  environment,
  results,
  schemaVersion = "report-1",
} = {}) {
  const built = screenshotSteps(labels);
  const failedSteps = error
    ? [{ api: "expect.toBeFocused", label: "Continue", status: "failed" }]
    : [];
  const attempt = {
    status,
    steps: steps ?? [...built.steps, ...failedSteps],
    artifacts: artifacts ?? built.artifacts,
    cleanup: { status: cleanup },
    ...(error ? { error } : {}),
    ...(expectedFailure ? { expectedFailure: true } : {}),
  };
  return {
    schemaVersion,
    ...(environment ? { environment } : {}),
    run: {
      results: results ?? [
        { file: SCENARIO_FILE, target: "web", titlePath: ["Demo scenario"], attempts: [attempt] },
      ],
    },
  };
}

function parsed(options) {
  return parseE2eReport(reportFixture(options), {
    resultsDir: RESULTS_DIR,
    expectedFile: SCENARIO_FILE,
  });
}

const ASSERTION_FAILURE = Object.freeze({
  code: "ASSERTION_FAILED",
  message: "expected: focused",
});

NodeTest.test("parseE2eReport joins passed screenshots to artifacts and skips failures", () => {
  const hash = "a".repeat(64);
  const environment = {
    os: "linux",
    arch: "x64",
    chromiumVersion: "131.0.6778.33",
    dpr: 2,
    locale: "en-US",
    timezone: "UTC",
    viewport: { width: 1280, height: 800 },
  };
  const report = reportFixture({
    steps: [
      { api: "app.open", label: "/pair#token=secret", status: "passed" },
      { api: "app.screenshot", label: "list-view", status: "passed", artifacts: ["shot-1"] },
      { api: "app.click", label: "Save", status: "passed" },
      { api: "app.screenshot", label: "detail-view", status: "passed", artifacts: ["shot-2"] },
      { api: "app.screenshot", label: "never-landed", status: "failed", artifacts: ["shot-3"] },
    ],
    artifacts: [
      {
        id: "shot-1",
        kind: "screenshot",
        path: "demo/attempt-1/screenshots/001-list-view.png",
        sha256: hash,
        size: 321,
        mediaType: "image/png",
      },
      { id: "video-1", kind: "video", path: "demo/attempt-1/video/video.webm" },
      { id: "shot-2", kind: "screenshot", path: "demo/attempt-1/screenshots/002-detail-view.png" },
      { id: "auto-failure", kind: "screenshot", path: "demo/attempt-1/screenshots/failure.png" },
      { id: "shot-3", kind: "screenshot", path: "demo/attempt-1/screenshots/003-never-landed.png" },
      { id: "trace-1", kind: "trace", path: "demo/attempt-1/trace.zip" },
      { id: "video-2", kind: "video", path: "demo/attempt-1/video/video-2.webm" },
    ],
    environment,
  });

  const result = parseE2eReport(report, { resultsDir: RESULTS_DIR, expectedFile: SCENARIO_FILE });

  NodeAssert.deepEqual(
    result.screenshots.map((shot) => shot.label),
    ["list-view", "detail-view"],
  );
  const [first, second] = result.screenshots;
  NodeAssert.equal(first.relativePath, "demo/attempt-1/screenshots/001-list-view.png");
  NodeAssert.equal(
    first.resolvedPath,
    NodePath.resolve(RESULTS_DIR, "demo/attempt-1/screenshots/001-list-view.png"),
  );
  NodeAssert.equal(first.sha256, hash);
  NodeAssert.equal(first.size, 321);
  NodeAssert.equal(first.mediaType, "image/png");
  NodeAssert.equal("sha256" in second, false);
  NodeAssert.equal("size" in second, false);
  NodeAssert.equal(second.mediaType, "image/png");
  NodeAssert.deepEqual(
    result.videos.map((video) => video.relativePath),
    ["demo/attempt-1/video/video.webm", "demo/attempt-1/video/video-2.webm"],
  );
  NodeAssert.equal(result.videos[0].mediaType, "video/webm");
  NodeAssert.equal(result.status, "passed");
  NodeAssert.equal(result.error, null);
  NodeAssert.equal(result.expectedFailure, false);
  NodeAssert.equal(result.cleanupStatus, "completed");
  NodeAssert.equal(result.cleanupComplete, true);
  NodeAssert.equal(result.title, "Demo scenario");
  NodeAssert.deepEqual(result.environment, environment);
  NodeAssert.deepEqual(
    parseE2eReport(JSON.stringify(report), {
      resultsDir: RESULTS_DIR,
      expectedFile: SCENARIO_FILE,
    }),
    result,
  );
});

NodeTest.test("parseE2eReport reads a failed attempt's error and failing step", () => {
  const result = parsed({ labels: ["state-a"], status: "failed", error: ASSERTION_FAILURE });

  NodeAssert.equal(result.status, "failed");
  NodeAssert.deepEqual(result.error, ASSERTION_FAILURE);
  NodeAssert.deepEqual(result.failedStep, { api: "expect.toBeFocused", label: "Continue" });
  NodeAssert.deepEqual(
    result.screenshots.map((shot) => shot.label),
    ["state-a"],
  );
});

function assertParseCode(report, code, options = {}) {
  NodeAssert.throws(
    () =>
      parseE2eReport(report, {
        resultsDir: RESULTS_DIR,
        expectedFile: SCENARIO_FILE,
        ...options,
      }),
    (error) => {
      NodeAssert.ok(error instanceof Tier2CaptureError, String(error));
      NodeAssert.equal(error.code, code);
      return true;
    },
  );
}

function executedResult(overrides = {}) {
  return {
    file: SCENARIO_FILE,
    target: "web",
    titlePath: ["Demo scenario"],
    attempts: [{ status: "passed", steps: [], artifacts: [] }],
    ...overrides,
  };
}

NodeTest.test("parseE2eReport rejects an unsupported schema, results or attempts", () => {
  assertParseCode(reportFixture({ schemaVersion: "report-2" }), "REPORT_SCHEMA_UNSUPPORTED");
  assertParseCode(null, "REPORT_MALFORMED");
  assertParseCode("{not json", "REPORT_MALFORMED");
  assertParseCode({ schemaVersion: "report-1", run: {} }, "REPORT_MALFORMED");
  assertParseCode(reportFixture({ results: [] }), "REPORT_NO_RESULT");
  assertParseCode(
    reportFixture({ results: [executedResult(), executedResult()] }),
    "REPORT_MULTIPLE_RESULTS",
  );
  assertParseCode(
    reportFixture({ results: [executedResult({ attempts: [] })] }),
    "REPORT_NO_ATTEMPT",
  );
  assertParseCode(
    reportFixture({
      results: [
        executedResult({
          attempts: [
            { status: "failed", steps: [], artifacts: [] },
            { status: "passed", steps: [], artifacts: [] },
          ],
        }),
      ],
    }),
    "REPORT_MULTIPLE_ATTEMPTS",
  );
  assertParseCode(
    reportFixture({ results: [executedResult({ attempts: [{ steps: [], artifacts: [] }] })] }),
    "REPORT_ATTEMPT_INCOMPLETE",
  );
  NodeAssert.throws(() => parseE2eReport(reportFixture(), {}), TypeError);
});

NodeTest.test("parseE2eReport rejects screenshots it cannot pair or trust", () => {
  assertParseCode(
    reportFixture({
      steps: [{ api: "app.screenshot", status: "passed", artifacts: ["shot-1"] }],
      artifacts: [{ id: "shot-1", kind: "screenshot", path: "a/001.png" }],
    }),
    "REPORT_SCREENSHOT_UNLABELED",
  );
  assertParseCode(
    reportFixture({
      steps: [{ api: "app.screenshot", label: "orphan", status: "passed", artifacts: [] }],
      artifacts: [],
    }),
    "REPORT_SCREENSHOT_ARTIFACT",
  );
  assertParseCode(
    reportFixture({
      steps: [{ api: "app.screenshot", label: "escape", status: "passed", artifacts: ["shot-1"] }],
      artifacts: [{ id: "shot-1", kind: "screenshot", path: "../../outside.png" }],
    }),
    "REPORT_ARTIFACT_ESCAPES",
  );
});

NodeTest.test("parseE2eReport ignores results for other files and targets", () => {
  const other = executedResult({ file: "scenarios/other.e2e.ts", titlePath: ["Other"] });
  const mobile = executedResult({ target: "ios", titlePath: ["Mobile"] });
  const unselected = executedResult({ file: "scenarios/idle.e2e.ts", attempts: [] });

  const result = parseE2eReport(
    reportFixture({ results: [other, mobile, unselected, executedResult()] }),
    { resultsDir: RESULTS_DIR, expectedFile: SCENARIO_FILE },
  );

  NodeAssert.equal(result.title, "Demo scenario");
});

NodeTest.test("evaluateTier2Outcome in diff mode needs matching clean passes", () => {
  const ok = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list", "detail"] }),
    afterReport: parsed({ labels: ["detail", "list"] }),
  });

  NodeAssert.equal(ok.ok, true);
  NodeAssert.equal(ok.verdict.mode, "diff");
  NodeAssert.equal(ok.verdict.passed, true);
  NodeAssert.equal(ok.verdict.passesOnHead, true);
  NodeAssert.equal(ok.verdict.failsOnBase, false);
  NodeAssert.equal(typeof ok.verdict.detail, "string");
  NodeAssert.deepEqual(ok.pairedLabels, ["detail", "list"]);

  const mismatch = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list", "only-base"] }),
    afterReport: parsed({ labels: ["list", "only-head"] }),
  });
  NodeAssert.equal(mismatch.ok, false);
  NodeAssert.equal(mismatch.code, "LABEL_MISMATCH");
  NodeAssert.match(mismatch.reason, /only-base/);
  NodeAssert.match(mismatch.reason, /only-head/);

  const duplicate = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list", "detail"] }),
    afterReport: parsed({ labels: ["list", "list"] }),
  });
  NodeAssert.equal(duplicate.code, "DUPLICATE_LABELS");

  const empty = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: [] }),
    afterReport: parsed({ labels: [] }),
  });
  NodeAssert.equal(empty.code, "NO_SCREENSHOTS");

  const headFailed = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list"] }),
    afterReport: parsed({ labels: ["list"], status: "failed", error: ASSERTION_FAILURE }),
  });
  NodeAssert.equal(headFailed.code, "HEAD_NOT_PASSED");

  const baseFailed = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list"], status: "failed", error: ASSERTION_FAILURE }),
    afterReport: parsed({ labels: ["list"] }),
  });
  NodeAssert.equal(baseFailed.code, "BASE_NOT_PASSED");

  const dirty = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list"] }),
    afterReport: parsed({ labels: ["list"], cleanup: "failed" }),
  });
  NodeAssert.equal(dirty.code, "HEAD_CLEANUP_INCOMPLETE");

  const missingProof = evaluateTier2Outcome({
    mode: "diff",
    beforeReport: parsed({ labels: ["list"] }),
    afterReport: parsed({ labels: ["list"] }),
    proofLabels: ["detail"],
  });
  NodeAssert.equal(missingProof.code, "PROOF_LABEL_MISSING_ON_BASE");
});

NodeTest.test("evaluateTier2Outcome in bug-proof mode proves a base failure and head pass", () => {
  const beforeReport = parsed({
    labels: ["state-a"],
    status: "failed",
    error: ASSERTION_FAILURE,
  });
  const afterReport = parsed({ labels: ["state-a", "state-b"] });

  const declared = evaluateTier2Outcome({
    mode: "bug-proof",
    beforeReport,
    afterReport,
    proofLabels: ["state-a"],
    expectedFailureAssertion: "toBeFocused",
  });

  NodeAssert.equal(declared.ok, true);
  NodeAssert.equal(declared.verdict.mode, "bug-proof");
  NodeAssert.equal(declared.verdict.passed, true);
  NodeAssert.equal(declared.verdict.failsOnBase, true);
  NodeAssert.equal(declared.verdict.passesOnHead, true);
  NodeAssert.equal(declared.verdict.expectedAssertion, "toBeFocused");
  NodeAssert.deepEqual(declared.verdict.proofLabels, ["state-a"]);
  NodeAssert.deepEqual(declared.verdict.failingAssertion, {
    code: "ASSERTION_FAILED",
    message: "expected: focused",
    step: { api: "expect.toBeFocused", label: "Continue" },
  });
  NodeAssert.deepEqual(declared.pairedLabels, ["state-a"]);
  NodeAssert.deepEqual(declared.headOnlyLabels, ["state-b"]);
  NodeAssert.deepEqual(declared.baseOnlyLabels, []);

  const derived = evaluateTier2Outcome({ mode: "bug-proof", beforeReport, afterReport });
  NodeAssert.equal(derived.ok, true);
  NodeAssert.deepEqual(derived.verdict.proofLabels, ["state-a"]);
  NodeAssert.equal("expectedAssertion" in derived.verdict, false);

  const wrongAssertion = evaluateTier2Outcome({
    mode: "bug-proof",
    beforeReport,
    afterReport,
    expectedFailureAssertion: "a different assertion",
  });
  NodeAssert.equal(wrongAssertion.code, "BASE_WRONG_ASSERTION");
});

NodeTest.test("evaluateTier2Outcome in bug-proof mode rejects evidence that proves nothing", () => {
  const failing = { status: "failed", error: ASSERTION_FAILURE };
  const head = parsed({ labels: ["a"] });
  const codeFor = (beforeOptions, afterReport = head, extra = {}) =>
    evaluateTier2Outcome({
      mode: "bug-proof",
      beforeReport: parsed(beforeOptions),
      afterReport,
      ...extra,
    }).code;

  NodeAssert.equal(
    codeFor({
      labels: ["a"],
      status: "failed",
      error: { code: "APP_START_FAILED", message: "the app did not start" },
    }),
    "BASE_INFRASTRUCTURE_ERROR",
  );
  NodeAssert.equal(
    codeFor({
      labels: ["a"],
      status: "failed",
      error: { code: "LOCATOR_NOT_FOUND", message: "no such control" },
    }),
    "BASE_INFRASTRUCTURE_ERROR",
  );
  NodeAssert.equal(
    codeFor({
      labels: ["a"],
      status: "timedOut",
      error: { code: "TIMEOUT", message: "the test timed out" },
    }),
    "BASE_TIMED_OUT",
  );
  NodeAssert.equal(codeFor({ labels: ["a"], status: "skipped" }), "BASE_SKIPPED");
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing, expectedFailure: true }),
    "BASE_EXPECTED_FAILURE",
  );
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing, cleanup: "failed" }),
    "BASE_CLEANUP_INCOMPLETE",
  );
  NodeAssert.equal(codeFor({ labels: ["a"] }), "BASE_PASSED");
  NodeAssert.equal(codeFor({ labels: [], ...failing }), "NO_PROOF_SCREENSHOTS");
  NodeAssert.equal(codeFor({ labels: ["a", "a"], ...failing }), "DUPLICATE_LABELS");
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing }, parsed({ labels: ["a"] }), {
      proofLabels: ["never-taken"],
    }),
    "PROOF_LABEL_MISSING_ON_BASE",
  );
  NodeAssert.equal(
    codeFor({ labels: ["a", "b"], ...failing }, parsed({ labels: ["a"] })),
    "PROOF_LABEL_MISSING_ON_HEAD",
  );
  NodeAssert.equal(
    codeFor(
      { labels: ["a"], ...failing },
      parsed({ labels: ["a"], status: "failed", error: ASSERTION_FAILURE }),
    ),
    "HEAD_NOT_PASSED",
  );
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing }, parsed({ labels: ["a"], cleanup: "timedOut" })),
    "HEAD_CLEANUP_INCOMPLETE",
  );
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing }, parsed({ labels: ["a"], expectedFailure: true })),
    "HEAD_EXPECTED_FAILURE",
  );
  NodeAssert.equal(
    codeFor({ labels: ["a"], ...failing }, parsed({ labels: ["a"], status: "skipped" })),
    "HEAD_SKIPPED",
  );
  NodeAssert.throws(
    () => evaluateTier2Outcome({ mode: "tier3", beforeReport: head, afterReport: head }),
    (error) => error instanceof Tier2CaptureError && error.code === "TIER2_INVALID_MODE",
  );
});

function assertValidManifest(manifest) {
  const validation = validateManifest(manifest);
  NodeAssert.deepEqual(validation.errors, []);
  NodeAssert.equal(validation.ok, true);
}

function git(cwd, args) {
  return NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: NodeOS.devNull, GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim();
}

const SCENARIO_SOURCE = "// demo scenario\nexport default {};\n";

function makeRepo() {
  const repoDir = makeDir("repo");
  git(repoDir, ["init", "-q"]);
  writeText(NodePath.join(repoDir, "marker.txt"), "before\n");
  writeText(NodePath.join(repoDir, "README.md"), "synthetic repo\n");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", "before"]);
  const beforeSha = git(repoDir, ["rev-parse", "HEAD"]);
  writeText(NodePath.join(repoDir, "marker.txt"), "after\n");
  writeText(NodePath.join(repoDir, "scripts", SCENARIO_FILE), SCENARIO_SOURCE);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "-m", "after"]);
  const afterSha = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, beforeSha, afterSha };
}

function labelSeed(label) {
  return [...label].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 50;
}

function writePng(filePath, { seed = 1, accent = false, width = 96, height = 64 } = {}) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const inAccent = accent && x >= 20 && x < 60 && y >= 16 && y < 40;
      png.data[offset] = inAccent ? 240 : (x * 3 + seed * 17) % 256;
      png.data[offset + 1] = inAccent ? 40 : (y * 5 + seed * 29) % 256;
      png.data[offset + 2] = inAccent ? 120 : ((x + y) * 7 + seed * 43) % 256;
      png.data[offset + 3] = 255;
    }
  }
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, PNG.sync.write(png));
}

function writeScenarioRun({ outRoot, plan, side, videoOn }) {
  const steps = [];
  const artifacts = [];
  plan.labels.forEach((label, index) => {
    const id = `shot-${index + 1}`;
    const number = String(index + 1).padStart(3, "0");
    const relativePath = `demo/attempt-1/screenshots/${number}-${label}.png`;
    writePng(NodePath.join(outRoot, "results", relativePath), {
      seed: labelSeed(label),
      accent: label === "changed-view" && side === "after",
    });
    steps.push({ api: "app.screenshot", label, status: "passed", artifacts: [id] });
    artifacts.push({ id, kind: "screenshot", path: relativePath });
  });
  if (plan.error) {
    steps.push({ api: "expect.toBeFocused", label: "Continue", status: "failed" });
    const failurePath = "demo/attempt-1/screenshots/failure.png";
    writePng(NodePath.join(outRoot, "results", failurePath), { seed: 5 });
    artifacts.push({ id: "auto-failure", kind: "screenshot", path: failurePath });
  }
  if (videoOn) {
    const videoPath = "demo/attempt-1/video/video.webm";
    writeText(NodePath.join(outRoot, "results", videoPath), "webm recording bytes");
    artifacts.push({ id: "video-1", kind: "video", path: videoPath });
  }
  const report = reportFixture({
    steps,
    artifacts,
    status: plan.status,
    error: plan.error,
    environment: plan.environment,
  });
  writeText(NodePath.join(outRoot, "report.json"), JSON.stringify(report));
}

function runRealGit(args, options) {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      args,
      { cwd: options.cwd, env: options.env, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      },
    );
  });
}

function createHarness(plans) {
  const calls = [];
  const events = [];
  const appLogAtStart = [];
  const e2eRuns = [];

  const fakeE2e = async (args, options) => {
    const appDir = options.env.T3_SCENARIO_APP_DIR;
    const side = NodeFS.readFileSync(NodePath.join(appDir, "marker.txt"), "utf8").trim();
    events.push(`start ${side}`);
    const appLogPath = NodePath.join(options.cwd, ".e2e", "app.log");
    appLogAtStart.push({ side, present: NodeFS.existsSync(appLogPath) });
    const plan = plans[side];
    const outRoot = NodePath.resolve(options.cwd, flagValue(args, "--output"));
    writeScenarioRun({ outRoot, plan, side, videoOn: args.includes("--video=on") });
    writeText(appLogPath, `${side} app log\n`);
    e2eRuns.push({ side, args: [...args], cwd: options.cwd, env: options.env });
    events.push(`end ${side}`);
    if (plan.exitCode) {
      throw Object.assign(new Error(`e2e exited with ${plan.exitCode}`), { code: plan.exitCode });
    }
    return NO_OUTPUT;
  };

  const execFile = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], cwd: options.cwd });
    if (command === "git") return runRealGit(args, options);
    if (command === "vp") {
      NodeFS.mkdirSync(NodePath.join(options.cwd, "node_modules"), { recursive: true });
      return NO_OUTPUT;
    }
    if (command === "node") return NO_OUTPUT;
    if (command === "./node_modules/.bin/e2e") return fakeE2e(args, options);
    if (command === "ffmpeg") {
      NodeFS.writeFileSync(args.at(-1), Buffer.alloc(8192, 3));
      return NO_OUTPUT;
    }
    if (command === "ffprobe") return { stdout: probeJson(), stderr: "" };
    throw enoent(command);
  };
  return { execFile, calls, events, appLogAtStart, e2eRuns };
}

const PASSING_ENVIRONMENT = Object.freeze({
  chromiumVersion: "131.0.6778.33",
  dpr: 1,
  viewport: { width: 1280, height: 800 },
});

async function withIsolatedTmpdir(run) {
  const tmpHome = makeDir("tmp-home");
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tmpHome;
  try {
    return await run(tmpHome);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

NodeTest.test("runTier2Capture writes a verified bundle and never touches worktrees", async () => {
  const { repoDir, beforeSha, afterSha } = makeRepo();
  const outDir = NodePath.join(makeDir("bundle-out"), "bundle");
  const harness = createHarness({
    before: {
      labels: ["changed-view", "static-view"],
      status: "passed",
      environment: PASSING_ENVIRONMENT,
    },
    after: {
      labels: ["changed-view", "static-view"],
      status: "passed",
      environment: PASSING_ENVIRONMENT,
    },
  });

  const { result, tmpHome } = await withIsolatedTmpdir(async (home) => {
    const unowned = NodePath.join(home, "jones-pr-visuals-tier2-unowned");
    writeText(NodePath.join(unowned, "keep.txt"), "not this run's scratch");
    const captured = await runTier2Capture({
      repoDir,
      scenario: "scripts/scenarios/demo.e2e.ts",
      mode: "diff",
      beforeSha,
      afterSha,
      outDir,
      video: true,
      videoSide: "after",
      generatedAt: "2026-12-14T00:00:00.000Z",
      execFile: harness.execFile,
      laptopGuard: async () => false,
      log: () => {},
    });
    return { result: captured, tmpHome: home };
  });

  const { manifest } = result;
  NodeAssert.equal(manifest.tier, "tier2-full-e2e");
  NodeAssert.equal(manifest.mode, "source-diff");
  NodeAssert.equal(manifest.schema, "jones-pr-visual-evidence/v1");
  NodeAssert.equal(manifest.generatedAt, "2026-12-14T00:00:00.000Z");
  assertValidManifest(manifest);
  NodeAssert.equal(manifest.revisions.before.sha, beforeSha);
  NodeAssert.equal(manifest.revisions.after.sha, afterSha);
  NodeAssert.deepEqual(manifest.revisions.camera, { sha: afterSha, source: "sha", dirty: false });
  NodeAssert.equal(manifest.environment.chromiumVersion, "131.0.6778.33");
  NodeAssert.equal(manifest.environment.dpr, 1);

  NodeAssert.equal(manifest.proofVerdict.mode, "diff");
  NodeAssert.equal(manifest.proofVerdict.passed, true);
  NodeAssert.equal(manifest.proofVerdict.scenario, "scripts/scenarios/demo.e2e.ts");
  NodeAssert.equal(
    manifest.proofVerdict.scenarioSha256,
    await computeFileSha256(NodePath.join(repoDir, "scripts", SCENARIO_FILE)),
  );
  NodeAssert.deepEqual(result.proofVerdict, manifest.proofVerdict);

  NodeAssert.deepEqual(
    manifest.frames.map((frame) => [frame.frameId, frame.outcome]),
    [
      ["changed-view", "paired"],
      ["static-view", "unchanged"],
    ],
  );
  const [changed, unchanged] = manifest.frames;
  NodeAssert.ok(changed.metrics.changedPixels > 0);
  NodeAssert.equal(unchanged.metrics.changedPixels, 0);
  NodeAssert.ok(changed.sheet && changed.before && changed.after && changed.diff);
  NodeAssert.equal(unchanged.sheet, undefined);
  NodeAssert.equal(unchanged.diff, undefined);
  const assets = [changed.sheet, changed.before, changed.after, changed.diff, unchanged.after];
  for (const asset of assets) {
    const written = await computeFileSha256(NodePath.join(outDir, asset.relativePath));
    NodeAssert.equal(written, asset.sha256);
  }

  NodeAssert.equal(changed.video.relativePath, "frames/changed-view/recording.mp4");
  NodeAssert.equal(changed.video.mediaType, "video/mp4");
  NodeAssert.equal(changed.video.codec, "h264");
  NodeAssert.equal(changed.video.side, "after");
  NodeAssert.equal(changed.video.bytes, 8192);
  NodeAssert.equal(
    await computeFileSha256(NodePath.join(outDir, changed.video.relativePath)),
    changed.video.sha256,
  );
  NodeAssert.equal(unchanged.video, undefined);
  NodeAssert.ok(manifest.coverageLimits.some((limit) => /video is the head run/.test(limit)));
  NodeAssert.deepEqual(result.warnings, []);

  NodeAssert.equal(result.bundleDir, outDir);
  NodeAssert.equal(result.manifestPath, NodePath.join(outDir, "manifest.json"));
  NodeAssert.equal(result.compareHtmlPath, NodePath.join(outDir, "compare.html"));
  NodeAssert.deepEqual(JSON.parse(NodeFS.readFileSync(result.manifestPath, "utf8")), manifest);
  NodeAssert.match(NodeFS.readFileSync(result.compareHtmlPath, "utf8"), /PR visual comparison/);
  const bundleFiles = NodeFS.readdirSync(outDir, { recursive: true }).map(String);
  NodeAssert.equal(
    bundleFiles.some((name) => name.includes(".tmp")),
    false,
  );

  NodeAssert.deepEqual(harness.events, ["start before", "end before", "start after", "end after"]);
  NodeAssert.deepEqual(harness.appLogAtStart, [
    { side: "before", present: false },
    { side: "after", present: false },
  ]);
  NodeAssert.equal(harness.e2eRuns.length, 2);
  for (const run of harness.e2eRuns) {
    NodeAssert.equal(NodePath.basename(run.cwd), "scripts");
    NodeAssert.equal(NodePath.basename(NodePath.dirname(run.cwd)), "camera");
    NodeAssert.equal(NodePath.basename(run.env.T3_SCENARIO_APP_DIR), run.side);
    NodeAssert.equal(run.env.E2E_TELEMETRY_DISABLED, "1");
  }
  NodeAssert.deepEqual(harness.e2eRuns[0].args, [
    "run",
    "scenarios/demo.e2e.ts",
    "--target",
    "web",
    "--workers",
    "1",
    "--retries",
    "0",
    "--output",
    ".e2e/tier2/before",
    "--video=on",
  ]);
  NodeAssert.equal(flagValue(harness.e2eRuns[1].args, "--output"), ".e2e/tier2/after");

  const installs = harness.calls.filter((call) => call.command === "vp");
  NodeAssert.deepEqual(
    installs.map((call) => NodePath.basename(call.cwd)),
    ["before", "after", "camera"],
  );
  for (const install of installs) {
    NodeAssert.deepEqual(install.args, ["install", "--prefer-offline", "--frozen-lockfile"]);
  }
  const browserInstall = harness.calls.find((call) => call.command === "node");
  NodeAssert.deepEqual(browserInstall.args, [
    "node_modules/playwright-core/cli.js",
    "install",
    "chromium",
  ]);
  NodeAssert.equal(NodePath.basename(browserInstall.cwd), "scripts");
  NodeAssert.equal(
    harness.calls.some((call) => call.args.includes("worktree") || call.command === "worktree"),
    false,
  );
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(repoDir, ".git", "worktrees")), false);

  NodeAssert.deepEqual(NodeFS.readdirSync(tmpHome), ["jones-pr-visuals-tier2-unowned"]);
});

NodeTest.test("runTier2Capture proves a bug on base and keeps requested diagnostics", async () => {
  const { repoDir, beforeSha, afterSha } = makeRepo();
  const outDir = NodePath.join(makeDir("bug-proof-out"), "bundle");
  const harness = createHarness({
    before: {
      labels: ["changed-view"],
      status: "failed",
      error: ASSERTION_FAILURE,
      exitCode: 1,
    },
    after: { labels: ["changed-view", "extra-after"], status: "passed" },
  });

  const result = await withIsolatedTmpdir(() =>
    runTier2Capture({
      repoDir,
      scenario: "scenarios/demo.e2e.ts",
      mode: "bug-proof",
      beforeSha,
      afterSha,
      outDir,
      proofLabels: ["changed-view"],
      expectedFailureAssertion: "expected: focused",
      keepScratch: true,
      execFile: harness.execFile,
      laptopGuard: async () => false,
      log: () => {},
    }),
  );

  const { manifest } = result;
  assertValidManifest(manifest);
  NodeAssert.equal(manifest.tier, "tier2-full-e2e");
  NodeAssert.equal(manifest.mode, "source-diff");
  NodeAssert.equal(manifest.proofVerdict.mode, "bug-proof");
  NodeAssert.equal(manifest.proofVerdict.failsOnBase, true);
  NodeAssert.equal(manifest.proofVerdict.passesOnHead, true);
  NodeAssert.equal(manifest.proofVerdict.expectedAssertion, "expected: focused");
  NodeAssert.equal(manifest.proofVerdict.failingAssertion.code, "ASSERTION_FAILED");
  NodeAssert.deepEqual(manifest.proofVerdict.proofLabels, ["changed-view"]);
  NodeAssert.deepEqual(
    manifest.frames.map((frame) => frame.frameId),
    ["changed-view"],
  );
  NodeAssert.equal(manifest.frames[0].video, undefined);
  NodeAssert.ok(manifest.coverageLimits.some((limit) => /extra-after/.test(limit)));
  NodeAssert.equal(manifest.environment.chromiumVersion, "unknown");
  NodeAssert.equal(manifest.environment.dpr, 1);
  NodeAssert.ok(
    manifest.coverageLimits.some((limit) => /did not state the Chromium version/.test(limit)),
  );
  NodeAssert.ok(harness.e2eRuns.every((run) => run.args.includes("--video=off")));
  NodeAssert.equal(
    harness.calls.some((call) => call.command === "ffmpeg" || call.command === "ffprobe"),
    false,
  );
  NodeAssert.equal(
    harness.calls.some((call) => call.args.includes("worktree")),
    false,
  );

  NodeAssert.notEqual(result.scratchRoot, null);
  const diagnosticsDir = NodePath.join(result.scratchRoot, "diagnostics");
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(diagnosticsDir, "before-app.log"), "utf8"),
    "before app log\n",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(diagnosticsDir, "after-app.log"), "utf8"),
    "after app log\n",
  );
  NodeFS.rmSync(result.scratchRoot, { recursive: true, force: true });
});

NodeTest.test("runTier2Capture rejects a bug proof whose base passes and cleans up", async () => {
  const { repoDir, beforeSha, afterSha } = makeRepo();
  const outDir = NodePath.join(makeDir("rejected-out"), "bundle");
  const harness = createHarness({
    before: { labels: ["changed-view"], status: "passed" },
    after: { labels: ["changed-view"], status: "passed" },
  });

  const tmpHome = await withIsolatedTmpdir(async (home) => {
    await NodeAssert.rejects(
      runTier2Capture({
        repoDir,
        scenario: "scripts/scenarios/demo.e2e.ts",
        mode: "bug-proof",
        beforeSha,
        afterSha,
        outDir,
        execFile: harness.execFile,
        laptopGuard: async () => false,
        log: () => {},
      }),
      (error) => {
        NodeAssert.ok(error instanceof Tier2CaptureError);
        NodeAssert.equal(error.code, "BASE_PASSED");
        NodeAssert.match(error.message, /does not reproduce the bug/);
        NodeAssert.equal(error.diagnostics.before.status, "passed");
        NodeAssert.equal(error.diagnostics.before.appLogTail, "before app log");
        return true;
      },
    );
    return home;
  });

  NodeAssert.equal(NodeFS.existsSync(outDir), false);
  NodeAssert.deepEqual(NodeFS.readdirSync(tmpHome), []);
});

NodeTest.test("runTier2Capture reports a run that wrote no report with the app log", async () => {
  const { repoDir, beforeSha, afterSha } = makeRepo();
  const outDir = NodePath.join(makeDir("no-report-out"), "bundle");
  const calls = [];
  const execFile = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], cwd: options.cwd });
    if (command === "git") return runRealGit(args, options);
    if (command === "./node_modules/.bin/e2e") {
      writeText(NodePath.join(options.cwd, ".e2e", "app.log"), "port already in use\n");
      throw Object.assign(new Error("e2e exited"), { code: 2 });
    }
    return NO_OUTPUT;
  };

  const tmpHome = await withIsolatedTmpdir(async (home) => {
    await NodeAssert.rejects(
      runTier2Capture({
        repoDir,
        scenario: "scripts/scenarios/demo.e2e.ts",
        beforeSha,
        afterSha,
        outDir,
        execFile,
        laptopGuard: async () => false,
        log: () => {},
      }),
      (error) => {
        NodeAssert.ok(error instanceof Tier2CaptureError);
        NodeAssert.equal(error.code, "TIER2_NO_REPORT");
        NodeAssert.match(error.message, /port already in use/);
        NodeAssert.equal(error.diagnostics.side, "before");
        return true;
      },
    );
    return home;
  });

  NodeAssert.equal(calls.filter((call) => call.command === "./node_modules/.bin/e2e").length, 1);
  NodeAssert.equal(NodeFS.existsSync(outDir), false);
  NodeAssert.deepEqual(NodeFS.readdirSync(tmpHome), []);
});

NodeTest.test("runTier2Capture copies a dirty working-tree camera when asked", async () => {
  const { repoDir, beforeSha, afterSha } = makeRepo();
  const scenarioPath = NodePath.join(repoDir, "scripts", SCENARIO_FILE);
  NodeFS.appendFileSync(scenarioPath, "// uncommitted edit\n");
  const outDir = NodePath.join(makeDir("worktree-camera-out"), "bundle");
  const harness = createHarness({
    before: { labels: ["changed-view"], status: "passed", environment: PASSING_ENVIRONMENT },
    after: { labels: ["changed-view"], status: "passed", environment: PASSING_ENVIRONMENT },
  });

  const result = await withIsolatedTmpdir(() =>
    runTier2Capture({
      repoDir,
      scenario: "scripts/scenarios/demo.e2e.ts",
      beforeSha,
      afterSha,
      cameraSha: "worktree",
      cameraSourceDir: repoDir,
      outDir,
      execFile: harness.execFile,
      laptopGuard: async () => false,
      log: () => {},
    }),
  );

  const { manifest } = result;
  NodeAssert.deepEqual(manifest.revisions.camera, {
    sha: afterSha,
    source: "source-dir",
    dirty: true,
  });
  NodeAssert.equal(manifest.proofVerdict.scenarioSha256, await computeFileSha256(scenarioPath));
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(repoDir, ".git", "worktrees")), false);
  NodeAssert.equal(
    harness.calls.some((call) => call.args.includes("worktree")),
    false,
  );
});

NodeTest.test("runTier2Capture blocks on a laptop with delegation instructions", async () => {
  const outDir = NodePath.join(makeDir("laptop-out"), "bundle");
  const { execFile, calls } = recordingExec({});
  const beforeSha = "a".repeat(40);
  const afterSha = "b".repeat(40);

  const tmpHome = await withIsolatedTmpdir(async (home) => {
    await NodeAssert.rejects(
      runTier2Capture({
        repoDir: "/nonexistent-repo",
        scenario: "scripts/scenarios/demo.e2e.ts",
        beforeSha,
        afterSha,
        outDir,
        execFile,
        laptopGuard: async () => true,
        log: () => {},
      }),
      (error) => {
        NodeAssert.ok(error instanceof Tier2CaptureError);
        NodeAssert.equal(error.code, "TIER2_LAPTOP_BLOCKED");
        NodeAssert.match(error.message, /MacBook/);
        NodeAssert.match(error.message, /delegate_task/);
        NodeAssert.match(error.message, /target\.environmentId/);
        NodeAssert.match(
          error.message,
          /capture-e2e --scenario scripts\/scenarios\/demo\.e2e\.ts/,
        );
        NodeAssert.ok(error.message.includes(beforeSha));
        NodeAssert.ok(error.message.includes(afterSha));
        return true;
      },
    );
    return home;
  });

  NodeAssert.equal(calls.length, 0);
  NodeAssert.equal(NodeFS.existsSync(outDir), false);
  NodeAssert.deepEqual(NodeFS.readdirSync(tmpHome), []);
});

NodeTest.test("runTier2Capture validates its inputs before doing any work", async () => {
  const { execFile, calls } = recordingExec({});
  const outDir = NodePath.join(makeDir("validation-out"), "bundle");
  const valid = {
    repoDir: "/nonexistent-repo",
    scenario: "scripts/scenarios/demo.e2e.ts",
    beforeSha: "a".repeat(40),
    afterSha: "b".repeat(40),
    outDir,
    execFile,
    laptopGuard: async () => false,
    log: () => {},
  };
  const rejectsWith = (overrides, code) =>
    NodeAssert.rejects(runTier2Capture({ ...valid, ...overrides }), (error) => {
      NodeAssert.ok(error instanceof Tier2CaptureError, String(error));
      NodeAssert.equal(error.code, code);
      return true;
    });

  await rejectsWith({ afterSha: "a".repeat(40) }, "TIER2_IDENTICAL_REVISIONS");
  await rejectsWith({ beforeSha: "abc123" }, "TIER2_INVALID_REVISION");
  await rejectsWith({ cameraSha: "main" }, "TIER2_INVALID_REVISION");
  await rejectsWith({ mode: "tier3" }, "TIER2_INVALID_MODE");
  await rejectsWith({ videoSide: "both" }, "TIER2_INVALID_OPTIONS");
  await rejectsWith({ proofLabels: [" "] }, "TIER2_INVALID_OPTIONS");
  await rejectsWith({ outDir: "" }, "TIER2_INVALID_OPTIONS");
  const badScenarios = [
    "",
    "/abs/scripts/scenarios/demo.e2e.ts",
    "scripts/scenarios/../../package.json",
    "scenarios/../../demo.e2e.ts",
    "scenarios/demo.ts",
    "other/demo.e2e.ts",
    "scripts/other/demo.e2e.ts",
    "scenarios",
    "scenarios\\demo.e2e.ts",
  ];
  for (const scenario of badScenarios) {
    await rejectsWith({ scenario }, "TIER2_INVALID_SCENARIO");
  }

  NodeAssert.equal(calls.length, 0);
  NodeAssert.equal(NodeFS.existsSync(outDir), false);
});
