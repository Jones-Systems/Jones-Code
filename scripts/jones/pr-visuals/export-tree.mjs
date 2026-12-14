import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { buildCompareHtml } from "./compare-html.mjs";
import {
  SIDE_RESULT_SCHEMA,
  buildManifest,
  computeBufferSha256,
  computeFileSha256,
  computeManifestDigest,
  serializeManifest,
} from "./manifest.mjs";

export const CAMERA_OVERLAY_PATHS = Object.freeze([
  "apps/web/vite.visuals.config.ts",
  "apps/web/src/jones/prVisuals",
]);

export const TIER1_COVERAGE_LIMITS = Object.freeze([
  "Tier 1 renders the real web AppRoot in headless Chromium against each revision's fake environment. It does not cover the desktop shell, native clients or a live server.",
  "Only the listed scenarios, themes and viewport were captured. UI states outside them are not covered.",
  "Seed data is synthetic, so layout and copy are real but provider output and timing are not.",
]);

const SCRATCH_PREFIX = "jones-pr-visuals-";
const SCRATCH_MARKER = ".jones-pr-visuals-owner";
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const FRAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SCENARIO_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;
const VALID_THEMES = ["dark", "light"];
const COPY_SKIPPED_NAMES = new Set(["node_modules", ".DS_Store"]);
const TAIL_LIMIT = 16_384;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const CAPTURE_TIMEOUT_MS = 20 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const PARITY_FIELDS = ["os", "arch", "chromiumVersion", "dpr", "locale", "timezone"];

export class CaptureError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "CaptureError";
  }
}

function appendTail(current, text) {
  const next = current + text;
  return next.length > TAIL_LIMIT ? next.slice(next.length - TAIL_LIMIT) : next;
}

function gitEnvironment() {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function runProcess(command, args, options = {}) {
  const { cwd, env, timeoutMs, mirror = false, collectStdout = true } = options;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    const stdoutChunks = [];
    let tail = "";
    child.stdout.on("data", (chunk) => {
      if (collectStdout) stdoutChunks.push(chunk);
      else tail = appendTail(tail, chunk.toString("utf8"));
      if (mirror) process.stderr.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      tail = appendTail(tail, chunk.toString("utf8"));
      if (mirror) process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      reject(
        new CaptureError(`Could not start ${command}. Is it installed and on PATH?`, {
          cause: error,
        }),
      );
    });
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout: Buffer.concat(stdoutChunks).toString("utf8"), tail });
    });
  });
}

async function runChecked(command, args, options = {}) {
  const label = options.label ?? `${command} ${args.join(" ")}`;
  const result = await runProcess(command, args, options);
  if (result.code !== 0) {
    const reason = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`;
    throw new CaptureError(`${label} failed (${reason}).\n${result.tail}`.trimEnd());
  }
  return result;
}

async function git(cwd, args) {
  const result = await runChecked("git", ["-C", cwd, ...args], {
    env: gitEnvironment(),
    timeoutMs: GIT_TIMEOUT_MS,
    label: `git ${args.join(" ")}`,
  });
  return result.stdout.trim();
}

function assertCommitSha(value, label) {
  if (typeof value !== "string" || !FULL_SHA_PATTERN.test(value)) {
    throw new CaptureError(`${label} must be a full 40-character lowercase commit SHA.`);
  }
  return value;
}

async function resolveCommit(cwd, ref) {
  if (typeof ref !== "string" || ref.length === 0 || ref.startsWith("-") || /[\s\0]/.test(ref)) {
    throw new CaptureError(`${JSON.stringify(ref)} is not a usable git revision.`);
  }
  const sha = await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  return assertCommitSha(sha, `The resolved revision for ${ref}`);
}

/**
 * Resolves the exact before and after SHAs. An explicit before wins;
 * otherwise before is the merge base of the base ref and after.
 */
export async function resolveMergeBaseAndHead({ cwd, baseRef, beforeSha, afterSha }) {
  const after = await resolveCommit(cwd, afterSha ?? "HEAD");
  if (beforeSha) {
    return { beforeSha: await resolveCommit(cwd, beforeSha), afterSha: after, baseRef: null };
  }
  const candidates = baseRef ? [baseRef] : ["origin/main", "main"];
  const failures = [];
  for (const candidate of candidates) {
    try {
      const base = await resolveCommit(cwd, candidate);
      const mergeBase = await git(cwd, ["merge-base", base, after]);
      return {
        beforeSha: assertCommitSha(mergeBase, `The merge base of ${candidate} and ${after}`),
        afterSha: after,
        baseRef: candidate,
      };
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new CaptureError(
    `Could not resolve a base revision (${candidates.join(", ")}). Pass --before <sha> or --base <ref>.\n${failures.join("\n")}`,
  );
}

/**
 * Repo-relative paths that differ between two commits, with renames split
 * into a delete and an add so both sides of a move are visible to planning.
 */
export async function listChangedFiles({ cwd, beforeSha, afterSha }) {
  assertCommitSha(beforeSha, "beforeSha");
  assertCommitSha(afterSha, "afterSha");
  const result = await runChecked(
    "git",
    [
      "-C",
      cwd,
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      beforeSha,
      afterSha,
      "--",
    ],
    { env: gitEnvironment(), timeoutMs: GIT_TIMEOUT_MS, label: "git diff --name-only" },
  );
  return result.stdout.split("\0").filter(Boolean).toSorted();
}

async function lstatOrNull(target) {
  try {
    return await NodeFSP.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function resolveInside(root, relativePath, label) {
  const resolvedRoot = NodePath.resolve(root);
  const target = NodePath.resolve(resolvedRoot, relativePath);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + NodePath.sep)) {
    throw new CaptureError(`${label} path ${relativePath} escapes ${resolvedRoot}.`);
  }
  return target;
}

async function assertNoSymlinkAncestors(root, relativePath) {
  const segments = relativePath.split("/").slice(0, -1);
  let current = NodePath.resolve(root);
  for (const segment of segments) {
    current = NodePath.join(current, segment);
    const info = await lstatOrNull(current);
    if (info === null) return;
    if (info.isSymbolicLink()) {
      throw new CaptureError(
        `${current} is a symlink, so the camera overlay would write outside the tree.`,
      );
    }
  }
}

async function ensureEmptyDirectory(directory) {
  await NodeFSP.mkdir(directory, { recursive: true });
  const entries = await NodeFSP.readdir(directory);
  if (entries.length > 0) throw new CaptureError(`${directory} is not empty.`);
}

function pipeArchiveToTar({ repoDir, sha, destDir }) {
  return new Promise((resolve, reject) => {
    const archive = NodeChildProcess.spawn("git", ["-C", repoDir, "archive", "--format=tar", sha], {
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const extract = NodeChildProcess.spawn("tar", ["-xf", "-", "-C", destDir], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    const outcomes = [];
    const stderr = { archive: "", extract: "" };
    const settle = (name, code) => {
      outcomes.push({ name, code });
      if (outcomes.length < 2) return;
      const failed = outcomes.filter((outcome) => outcome.code !== 0);
      if (failed.length === 0) {
        resolve();
        return;
      }
      const detail = failed
        .map((outcome) => `${outcome.name} exited ${outcome.code}: ${stderr[outcome.name].trim()}`)
        .join("; ");
      reject(new CaptureError(`Exporting ${sha} failed: ${detail}`));
    };
    archive.stderr.on("data", (chunk) => {
      stderr.archive = appendTail(stderr.archive, chunk.toString("utf8"));
    });
    extract.stderr.on("data", (chunk) => {
      stderr.extract = appendTail(stderr.extract, chunk.toString("utf8"));
    });
    archive.on("error", (error) => {
      reject(new CaptureError("Could not start git archive.", { cause: error }));
    });
    extract.on("error", (error) => {
      reject(new CaptureError("Could not start tar.", { cause: error }));
    });
    extract.stdin.on("error", () => {
      stderr.extract = appendTail(stderr.extract, "tar closed its input early. ");
    });
    archive.stdout.pipe(extract.stdin);
    archive.on("close", (code) => settle("archive", code));
    extract.on("close", (code) => settle("extract", code));
  });
}

async function copyWorkingTree({ repoDir, destDir }) {
  const listing = await runChecked(
    "git",
    ["-C", repoDir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { env: gitEnvironment(), timeoutMs: GIT_TIMEOUT_MS, label: "git ls-files" },
  );
  let fileCount = 0;
  for (const relativePath of listing.stdout.split("\0").filter(Boolean)) {
    const source = resolveInside(repoDir, relativePath, "Working tree");
    const target = resolveInside(destDir, relativePath, "Export");
    const info = await lstatOrNull(source);
    if (info === null || info.isDirectory()) continue;
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    if (info.isSymbolicLink()) {
      await NodeFSP.symlink(await NodeFSP.readlink(source), target);
    } else {
      await NodeFSP.copyFile(source, target);
    }
    fileCount += 1;
  }
  return fileCount;
}

/**
 * Extracts a read-only snapshot of a commit with `git archive`. It never
 * touches the caller's checkout, index or worktrees.
 */
export async function exportRevisionTree({ repoDir, sha, destDir, workingTreeFallback = false }) {
  assertCommitSha(sha, "sha");
  await ensureEmptyDirectory(destDir);
  const probe = await runProcess("git", ["-C", repoDir, "cat-file", "-e", `${sha}^{commit}`], {
    env: gitEnvironment(),
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (probe.code === 0) {
    await pipeArchiveToTar({ repoDir, sha, destDir });
    return { method: "git-archive", sha, destDir };
  }
  if (!workingTreeFallback) {
    throw new CaptureError(
      `Commit ${sha} is not available in ${repoDir}. Fetch it first (git fetch origin ${sha}).`,
    );
  }
  const fileCount = await copyWorkingTree({ repoDir, destDir });
  return { method: "working-tree", sha, destDir, fileCount };
}

async function copyOverlayEntry({ source, target, relativePath, copied }) {
  const info = await NodeFSP.lstat(source);
  if (info.isSymbolicLink()) {
    throw new CaptureError(`The camera overlay refuses the symlink ${relativePath}.`);
  }
  if (info.isFile()) {
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.copyFile(source, target);
    copied.push({
      path: relativePath,
      sha256: await computeFileSha256(target),
      bytes: info.size,
    });
    return;
  }
  if (!info.isDirectory()) {
    throw new CaptureError(
      `The camera overlay only copies files and directories: ${relativePath}.`,
    );
  }
  await NodeFSP.mkdir(target, { recursive: true });
  const names = (await NodeFSP.readdir(source))
    .filter((name) => !COPY_SKIPPED_NAMES.has(name))
    .toSorted();
  for (const name of names) {
    await copyOverlayEntry({
      source: NodePath.join(source, name),
      target: NodePath.join(target, name),
      relativePath: `${relativePath}/${name}`,
      copied,
    });
  }
}

/**
 * Copies only the camera files into a tree, replacing whatever that tree had
 * at those paths. Returns each copied file's hash and one digest over them.
 */
export async function overlayCameraFiles({ cameraSourceDir, targetTreeDir }) {
  const copied = [];
  for (const relativePath of CAMERA_OVERLAY_PATHS) {
    const source = resolveInside(cameraSourceDir, relativePath, "Camera source");
    const target = resolveInside(targetTreeDir, relativePath, "Target tree");
    if ((await lstatOrNull(source)) === null) {
      throw new CaptureError(`The camera file ${relativePath} is missing from ${cameraSourceDir}.`);
    }
    await assertNoSymlinkAncestors(targetTreeDir, relativePath);
    await NodeFSP.rm(target, { recursive: true, force: true });
    await copyOverlayEntry({ source, target, relativePath, copied });
  }
  const files = copied.toSorted((left, right) => left.path.localeCompare(right.path));
  const listing = files.map((file) => `${file.sha256}  ${file.path}\n`).join("");
  return { files, overlayFilesSha256: computeBufferSha256(Buffer.from(listing, "utf8")) };
}

/**
 * Mirrors scripts/jones/laptop-test-guard.ts so a blocked MacBook fails here
 * with a delegation command instead of a bare exit from the Vitest config.
 */
export async function checkLaptopGuard({ env = process.env } = {}) {
  try {
    const guard = await import("../laptop-test-guard.ts");
    return guard.shouldBlockLaptopTests("vitest", { env }) === true;
  } catch {
    return false;
  }
}

export function laptopBlockedMessage({ beforeSha, afterSha } = {}) {
  return [
    "Tier 1 PR visual capture drives headless Chromium and is blocked on this MacBook.",
    "Run it in CI:",
    "  vp run visuals:dispatch --pr <number>",
    "Or run it on a linked host (Mac mini first): use delegate_task with that host's target.environmentId and this command:",
    `  node scripts/jones/pr-visuals/cli.mjs capture --before ${beforeSha ?? "<sha>"} --after ${afterSha ?? "<sha>"} --out <dir>`,
  ].join("\n");
}

function normalizeArchitecture(machine) {
  const aliases = { x86_64: "x64", aarch64: "arm64" };
  return aliases[machine] ?? machine;
}

function describeHost() {
  return { os: NodeOS.type().toLowerCase(), arch: normalizeArchitecture(NodeOS.machine()) };
}

async function readSideResult(sideDir, { side, expectedRevisionSha }) {
  const resultPath = NodePath.join(sideDir, "side-result.json");
  let parsed;
  try {
    parsed = JSON.parse(await NodeFSP.readFile(resultPath, "utf8"));
  } catch (error) {
    throw new CaptureError(`The ${side} capture wrote no readable side-result.json.`, {
      cause: error,
    });
  }
  if (parsed?.schema !== SIDE_RESULT_SCHEMA) {
    throw new CaptureError(
      `The ${side} side result has schema ${parsed?.schema}, not ${SIDE_RESULT_SCHEMA}.`,
    );
  }
  if (parsed.side !== side) {
    throw new CaptureError(`The ${side} side result says it is the ${parsed.side} side.`);
  }
  if (parsed.revisionSha !== expectedRevisionSha) {
    throw new CaptureError(
      `The ${side} side result is for ${parsed.revisionSha}, not ${expectedRevisionSha}.`,
    );
  }
  const environment = parsed.environment;
  if (typeof environment?.chromiumVersion !== "string" || typeof environment?.dpr !== "number") {
    throw new CaptureError(
      `The ${side} side result has no Chromium version or device pixel ratio.`,
    );
  }
  if (!Array.isArray(parsed.frames)) {
    throw new CaptureError(`The ${side} side result has no frames list.`);
  }
  const seen = new Set();
  for (const frame of parsed.frames) {
    if (typeof frame?.frameId !== "string" || !FRAME_ID_PATTERN.test(frame.frameId)) {
      throw new CaptureError(
        `The ${side} side result has an invalid frameId ${JSON.stringify(frame?.frameId)}.`,
      );
    }
    if (seen.has(frame.frameId)) {
      throw new CaptureError(`The ${side} side result repeats frame ${frame.frameId}.`);
    }
    seen.add(frame.frameId);
    if (frame.status === "captured" || frame.status === "anchored") {
      const pngPath = resolveInside(
        sideDir,
        String(frame.relativePngPath),
        `${side} frame ${frame.frameId}`,
      );
      const sha256 = await computeFileSha256(pngPath).catch((error) => {
        throw new CaptureError(`The ${side} frame ${frame.frameId} PNG is unreadable.`, {
          cause: error,
        });
      });
      if (sha256 !== frame.sha256) {
        throw new CaptureError(
          `The ${side} frame ${frame.frameId} PNG does not match its recorded SHA-256.`,
        );
      }
    }
  }
  return { ...parsed, sideDir };
}

function assertEnvironmentParity(before, after) {
  const left = { ...describeHost(), ...before.environment };
  const right = { ...describeHost(), ...after.environment };
  for (const field of PARITY_FIELDS) {
    if (left[field] !== undefined && right[field] !== undefined && left[field] !== right[field]) {
      throw new CaptureError(
        `The two captures ran in different environments (${field}: ${left[field]} vs ${right[field]}), so their pixels are not comparable.`,
      );
    }
  }
}

/**
 * Pairs head frames with base frames by frameId. Anything that would make a
 * comparison dishonest is a hard error: a failed or missing head frame, a
 * frame only one side produced, or a scenario and theme nothing captured.
 */
export function pairSideResults({ before, after, scenarios = [], themes = [] }) {
  for (const scenarioId of scenarios) {
    for (const theme of themes) {
      if (!after.frames.some((frame) => frame.scenarioId === scenarioId && frame.theme === theme)) {
        throw new CaptureError(
          `The head capture produced no ${theme} frame for scenario ${scenarioId}.`,
        );
      }
    }
  }
  const baseFrames = new Map((before?.frames ?? []).map((frame) => [frame.frameId, frame]));
  const afterIds = new Set(after.frames.map((frame) => frame.frameId));
  for (const frameId of baseFrames.keys()) {
    if (!afterIds.has(frameId)) {
      throw new CaptureError(
        `The head side result is missing frame ${frameId} that the base captured.`,
      );
    }
  }

  return after.frames.map((afterFrame) => {
    const { frameId } = afterFrame;
    if (afterFrame.status !== "captured") {
      throw new CaptureError(
        `The head frame ${frameId} has status ${afterFrame.status}; head frames must be captured.`,
      );
    }
    if (afterFrame.renderedTheme !== undefined && afterFrame.renderedTheme !== afterFrame.theme) {
      throw new CaptureError(
        `The head frame ${frameId} rendered ${afterFrame.renderedTheme}, not ${afterFrame.theme}.`,
      );
    }
    const common = {
      frameId,
      scenarioId: afterFrame.scenarioId,
      baseFrameKey: afterFrame.baseFrameKey,
      title: afterFrame.title,
      theme: afterFrame.theme,
      viewport: afterFrame.viewport,
      afterFrame,
    };
    if (before === null || before === undefined) {
      return {
        ...common,
        kind: "head-only",
        anchorLabel: "Single revision capture; there is no base to compare",
        beforeFrame: null,
      };
    }
    const beforeFrame = baseFrames.get(frameId);
    if (beforeFrame === undefined) {
      throw new CaptureError(`The base side result is missing frame ${frameId}.`);
    }
    if (beforeFrame.status === "not_in_base") {
      return {
        ...common,
        kind: "head-only",
        anchorLabel: beforeFrame.anchorLabel ?? null,
        beforeFrame: null,
      };
    }
    if (beforeFrame.status !== "captured" && beforeFrame.status !== "anchored") {
      throw new CaptureError(
        `The base frame ${frameId} has unexpected status ${beforeFrame.status}.`,
      );
    }
    if (
      beforeFrame.viewport?.width !== afterFrame.viewport?.width ||
      beforeFrame.viewport?.height !== afterFrame.viewport?.height
    ) {
      throw new CaptureError(`The frame ${frameId} used different viewports on the two sides.`);
    }
    return {
      ...common,
      kind: beforeFrame.status === "anchored" ? "anchored" : "pair",
      anchorLabel: beforeFrame.status === "anchored" ? (beforeFrame.anchorLabel ?? null) : null,
      beforeFrame,
    };
  });
}

async function describeAsset(bundleDir, relativePath, tools) {
  const absolutePath = NodePath.join(bundleDir, relativePath);
  const info = await tools.readPngInfo(absolutePath, { allowFlat: true });
  return {
    relativePath,
    sha256: await computeFileSha256(absolutePath),
    bytes: info.bytes,
    width: info.width,
    height: info.height,
  };
}

async function buildFrameRecord({ pair, sideDirs, bundleDir, context, tools }) {
  const frameDirectory = `frames/${pair.frameId}`;
  const absoluteDirectory = NodePath.join(bundleDir, frameDirectory);
  await NodeFSP.mkdir(absoluteDirectory, { recursive: true });

  const afterPath = NodePath.join(absoluteDirectory, "after.png");
  await NodeFSP.copyFile(NodePath.join(sideDirs.after, pair.afterFrame.relativePngPath), afterPath);
  const record = {
    frameId: pair.frameId,
    scenarioId: pair.scenarioId,
    baseFrameKey: pair.baseFrameKey,
    title: pair.title,
    theme: pair.theme,
    viewport: pair.viewport,
    anchorLabel: pair.anchorLabel ?? null,
    metrics: null,
  };

  let outcome = "head-only";
  let beforePath = null;
  let metrics = null;
  if (pair.beforeFrame !== null) {
    beforePath = NodePath.join(absoluteDirectory, "before.png");
    await NodeFSP.copyFile(
      NodePath.join(sideDirs.before, pair.beforeFrame.relativePngPath),
      beforePath,
    );
    const diffPath = NodePath.join(absoluteDirectory, "diff.png");
    metrics = await tools.comparePngFiles(beforePath, afterPath, diffPath);
    outcome =
      pair.kind === "anchored" ? "anchored" : metrics.changedPixels === 0 ? "unchanged" : "paired";
  }
  record.outcome = outcome;
  if (metrics !== null) {
    record.metrics = {
      changedPixels: metrics.changedPixels,
      totalPixels: metrics.totalPixels,
      diffRatio: metrics.diffRatio,
      dimensionsChanged: metrics.dimensionsChanged,
      beforeWidth: metrics.beforeWidth,
      beforeHeight: metrics.beforeHeight,
      afterWidth: metrics.afterWidth,
      afterHeight: metrics.afterHeight,
      bounds: metrics.bounds,
    };
    // CI summaries read the delta straight off the frame or its diff asset.
    record.changedPixels = metrics.changedPixels;
    record.diffRatio = metrics.diffRatio;
  }

  if (outcome !== "unchanged") {
    await tools.composeComparisonSheet({
      beforePath,
      afterPath,
      outPath: NodePath.join(absoluteDirectory, "sheet.png"),
      title: pair.title,
      frameId: pair.frameId,
      theme: pair.theme,
      viewport: pair.viewport,
      dpr: context.dpr,
      tier: context.tier,
      beforeSha: context.beforeSha,
      afterSha: context.afterSha,
      outcome,
      anchorLabel: pair.anchorLabel,
      diffRatio: metrics?.diffRatio,
      changedPixels: metrics?.changedPixels,
    });
    record.sheet = await describeAsset(bundleDir, `${frameDirectory}/sheet.png`, tools);
  }
  record.after = await describeAsset(bundleDir, `${frameDirectory}/after.png`, tools);
  if (beforePath !== null) {
    record.before = await describeAsset(bundleDir, `${frameDirectory}/before.png`, tools);
  }
  if (metrics !== null && metrics.diffWritten) {
    record.diff = {
      ...(await describeAsset(bundleDir, `${frameDirectory}/diff.png`, tools)),
      changedPixels: metrics.changedPixels,
      diffRatio: metrics.diffRatio,
    };
  }
  return record;
}

async function resolveCamera({ repoDir, cameraSha, cameraSourceDir, scratchRoot, log }) {
  const describeDirectory = async (directory, source) => {
    const sha = await git(directory, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
    const status = await git(directory, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ...CAMERA_OVERLAY_PATHS,
    ]).catch(() => null);
    return { dir: directory, source, sha, dirty: status !== null && status.length > 0 };
  };
  if (cameraSourceDir) return describeDirectory(NodePath.resolve(cameraSourceDir), "source-dir");
  if (cameraSha && cameraSha !== "worktree") {
    const sha = await resolveCommit(repoDir, cameraSha);
    const dir = NodePath.join(scratchRoot, "camera");
    log(`Exporting camera files from ${sha.slice(0, 7)}`);
    await exportRevisionTree({ repoDir, sha, destDir: dir });
    return { dir, source: "sha", sha, dirty: false };
  }
  return describeDirectory(NodePath.resolve(repoDir), "repo-working-tree");
}

async function assertDependenciesPresent(treeDir) {
  if ((await lstatOrNull(NodePath.join(treeDir, "node_modules"))) === null) {
    throw new CaptureError(
      `${treeDir} has no node_modules. Skipping the install only works when dependencies are already provisioned; omit --skip-install to run vp install --prefer-offline --frozen-lockfile.`,
    );
  }
}

async function captureSide({
  side,
  treeDir,
  revisionSha,
  scenarios,
  themes,
  scratchRoot,
  installDeps,
  log,
}) {
  const sideOut = NodePath.join(scratchRoot, "out", side);
  await NodeFSP.mkdir(sideOut, { recursive: true });
  if (installDeps) {
    log(`Installing dependencies for the ${side} tree`);
    await runChecked("vp", ["install", "--prefer-offline", "--frozen-lockfile"], {
      cwd: treeDir,
      env: process.env,
      mirror: true,
      collectStdout: false,
      timeoutMs: INSTALL_TIMEOUT_MS,
      label: `vp install (${side})`,
    });
  } else {
    await assertDependenciesPresent(treeDir);
  }
  log(`Capturing the ${side} tree at ${revisionSha.slice(0, 7)}`);
  await runChecked("vp", ["test", "run", "--config", "vite.visuals.config.ts"], {
    cwd: NodePath.join(treeDir, "apps", "web"),
    env: {
      ...process.env,
      JONES_PR_VISUALS_OUT: sideOut,
      JONES_PR_VISUALS_SIDE: side,
      JONES_PR_VISUALS_SCENARIOS: scenarios.join(","),
      JONES_PR_VISUALS_THEMES: themes.join(","),
      JONES_PR_VISUALS_REVISION: revisionSha,
    },
    mirror: true,
    collectStdout: false,
    timeoutMs: CAPTURE_TIMEOUT_MS,
    label: `vp test run (${side} capture)`,
  });
  return readSideResult(sideOut, { side, expectedRevisionSha: revisionSha });
}

async function removeOwnedScratch(scratchRoot, ownerToken) {
  const marker = await NodeFSP.readFile(NodePath.join(scratchRoot, SCRATCH_MARKER), "utf8").catch(
    () => null,
  );
  if (marker !== ownerToken || !NodePath.basename(scratchRoot).startsWith(SCRATCH_PREFIX)) return;
  await NodeFSP.rm(scratchRoot, { recursive: true, force: true });
}

async function assertUsableOutDirectory(outDir) {
  const info = await lstatOrNull(outDir);
  if (info === null) return;
  if (!info.isDirectory() || (await NodeFSP.readdir(outDir)).length > 0) {
    throw new CaptureError(
      `The output directory ${outDir} already exists and is not empty. Choose another --out.`,
    );
  }
}

function validateCaptureInputs({ scenarios, themes }) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new CaptureError("At least one scenario is required.");
  }
  for (const scenarioId of scenarios) {
    if (!SCENARIO_ID_PATTERN.test(scenarioId)) {
      throw new CaptureError(`${JSON.stringify(scenarioId)} is not a scenario id.`);
    }
  }
  if (
    !Array.isArray(themes) ||
    themes.length === 0 ||
    themes.some((theme) => !VALID_THEMES.includes(theme))
  ) {
    throw new CaptureError(`themes must be a non-empty list from ${VALID_THEMES.join(", ")}.`);
  }
}

/**
 * Captures the before and after revisions in disposable exports, overlays the
 * camera, and writes a verified evidence bundle (frames, manifest, compare.html)
 * to `outDir`. Only the scratch root this call creates is ever removed.
 */
export async function runTier1Capture({
  repoDir,
  beforeSha,
  afterSha,
  cameraSha,
  cameraSourceDir,
  scenarios,
  themes,
  outDir,
  installDeps = true,
  keepScratch = false,
  generatedAt,
  env = process.env,
  log = (message) => process.stderr.write(`[pr-visuals] ${message}\n`),
}) {
  assertCommitSha(beforeSha, "beforeSha");
  assertCommitSha(afterSha, "afterSha");
  validateCaptureInputs({ scenarios, themes });
  // Loaded here so planning and path helpers work before dependencies are installed.
  const { comparePngFiles, readPngInfo } = await import("./diff.mjs");
  const { composeComparisonSheet } = await import("./sheet.mjs");
  const tools = { comparePngFiles, readPngInfo, composeComparisonSheet };
  if (await checkLaptopGuard({ env })) {
    throw new CaptureError(laptopBlockedMessage({ beforeSha, afterSha }));
  }
  const finalDir = NodePath.resolve(outDir);
  await assertUsableOutDirectory(finalDir);

  const scratchRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), SCRATCH_PREFIX));
  const ownerToken = NodeCrypto.randomUUID();
  await NodeFSP.writeFile(NodePath.join(scratchRoot, SCRATCH_MARKER), ownerToken);
  try {
    const singleRevision = beforeSha === afterSha;
    const camera = await resolveCamera({ repoDir, cameraSha, cameraSourceDir, scratchRoot, log });
    const sides = singleRevision
      ? [{ side: "after", sha: afterSha }]
      : [
          { side: "before", sha: beforeSha },
          { side: "after", sha: afterSha },
        ];

    const results = {};
    let overlay = null;
    for (const { side, sha } of sides) {
      const treeDir = NodePath.join(scratchRoot, side);
      log(`Exporting ${side} ${sha.slice(0, 7)}`);
      await exportRevisionTree({ repoDir, sha, destDir: treeDir });
      overlay = await overlayCameraFiles({ cameraSourceDir: camera.dir, targetTreeDir: treeDir });
      results[side] = await captureSide({
        side,
        treeDir,
        revisionSha: sha,
        scenarios,
        themes,
        scratchRoot,
        installDeps,
        log,
      });
    }
    if (!singleRevision) assertEnvironmentParity(results.before, results.after);

    const pairs = pairSideResults({
      before: singleRevision ? null : results.before,
      after: results.after,
      scenarios,
      themes,
    });

    const bundleDir = NodePath.join(scratchRoot, "bundle");
    await NodeFSP.mkdir(bundleDir, { recursive: true });
    const sideDirs = { before: results.before?.sideDir, after: results.after.sideDir };
    const context = {
      dpr: results.after.environment.dpr,
      tier: "tier1-web-vitest",
      beforeSha,
      afterSha,
    };
    const frames = [];
    for (const pair of pairs) {
      frames.push(await buildFrameRecord({ pair, sideDirs, bundleDir, context, tools }));
    }

    const manifest = buildManifest({
      mode: singleRevision ? "single-revision" : "source-diff",
      tier: context.tier,
      revisions: {
        before: { sha: beforeSha },
        after: { sha: afterSha },
        camera: {
          sha: camera.sha,
          source: camera.source,
          overlayFilesSha256: overlay.overlayFilesSha256,
          dirty: camera.dirty,
        },
      },
      environment: {
        ...describeHost(),
        chromiumVersion: results.after.environment.chromiumVersion,
        dpr: results.after.environment.dpr,
        ...(results.after.environment.locale ? { locale: results.after.environment.locale } : {}),
        ...(results.after.environment.timezone
          ? { timezone: results.after.environment.timezone }
          : {}),
      },
      coverageLimits: [
        ...TIER1_COVERAGE_LIMITS,
        `Captured scenarios: ${scenarios.join(", ")}. Themes: ${themes.join(", ")}.`,
      ],
      frames,
      generatedAt,
    });
    const manifestPath = NodePath.join(bundleDir, "manifest.json");
    await NodeFSP.writeFile(manifestPath, serializeManifest(manifest), "utf8");
    await buildCompareHtml({
      manifest,
      bundleDir,
      outPath: NodePath.join(bundleDir, "compare.html"),
    });

    await NodeFSP.mkdir(NodePath.dirname(finalDir), { recursive: true });
    await NodeFSP.cp(bundleDir, finalDir, { recursive: true });
    return {
      outDir: finalDir,
      manifestPath: NodePath.join(finalDir, "manifest.json"),
      compareHtmlPath: NodePath.join(finalDir, "compare.html"),
      manifest,
      digest: computeManifestDigest(manifest),
      scratchRoot: keepScratch ? scratchRoot : null,
    };
  } finally {
    if (keepScratch) log(`Kept scratch at ${scratchRoot}`);
    else await removeOwnedScratch(scratchRoot, ownerToken);
  }
}
