import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { buildCompareHtml } from "./compare-html.mjs";
import { comparePngFiles, readPngInfo } from "./diff.mjs";
import {
  ManifestValidationError,
  buildManifest,
  canonicalJson,
  computeBufferSha256,
  computeFileSha256,
  serializeManifest,
  validateManifest,
} from "./manifest.mjs";
import { composeComparisonSheet } from "./sheet.mjs";

/**
 * Tier 3 and 4 evidence importer. Producers outside the Vitest camera (Browser
 * Preview, the Electron harness, the mobile showcase and audit tools,
 * agent-device, and scenario proofs) hand over their own PNGs; this module
 * verifies them, pairs them by a stable key, and writes the same evidence
 * bundle (frames, manifest.json, compare.html) the Tier 1 camera produces.
 */

export const VALID_IMPORT_SOURCES = Object.freeze([
  "preview",
  "electron",
  "mobile-showcase",
  "mobile-audit",
  "agent-device",
  "scenario-proof",
]);
export const IMPORT_SIDE_SCHEMA = "jones-pr-visual-import-side/v1";

const ELECTRON_SCHEMA = "jones-code-ui-evidence/v1";
const ELECTRON_CAPTURE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.png$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
const MAX_KEY_LENGTH = 128;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_DEPTH = 8;
const UNKNOWN = "unknown";
const NATIVE_RENDERER = "not-applicable (native capture)";
const BASE_UNAVAILABLE_LABEL = "Base capture unavailable";
const RECORDING_FILE_NAME = "recording.mp4";
const BUNDLE_SCRATCH_PREFIX = "pr-visuals-import-";
// browser-screenshot-<timestamp or uuid>.png: the Preview tool's auto-generated names. They
// differ on every run, so two sides can never pair by name.
const RANDOM_CAPTURE_NAME =
  /^browser-screenshot-.*(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{8,})\.png$/i;

const TIERS_BY_SOURCE = Object.freeze({
  preview: ["tier3-preview"],
  electron: ["tier4-native"],
  "mobile-showcase": ["tier4-native"],
  "mobile-audit": ["tier4-native"],
  "agent-device": ["tier4-native"],
  "scenario-proof": ["tier2-full-e2e", "tier4-native"],
});
const NATIVE_RENDERER_SOURCES = new Set(["mobile-showcase", "mobile-audit", "agent-device"]);
const SOURCE_LABELS = Object.freeze({
  preview: "Browser Preview",
  electron: "native Electron desktop",
  "mobile-showcase": "mobile store-showcase",
  "mobile-audit": "mobile audit",
  "agent-device": "agent-device native",
  "scenario-proof": "end-to-end scenario proof",
});
const BUILD_CORRESPONDENCE = Object.freeze(["receipt-matched", "unproved"]);
const ENVIRONMENT_PARITY_FIELDS = ["os", "arch", "chromiumVersion", "dpr", "device", "osVersion"];

export class ImportVisualError extends Error {
  /**
   * @param {string} code A stable machine-readable reason, such as `symlink` or `sha-mismatch`.
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = "ImportVisualError";
    this.code = code;
  }
}

function fail(code, message, options) {
  return new ImportVisualError(code, message, options);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function assertSource(source) {
  if (!VALID_IMPORT_SOURCES.includes(source)) {
    throw fail(
      "invalid-source",
      `The import source ${JSON.stringify(source)} is not one of ${VALID_IMPORT_SOURCES.join(", ")}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Keys and paths
// ---------------------------------------------------------------------------

function slugify(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function capKey(slug) {
  if (slug.length <= MAX_KEY_LENGTH) return slug;
  const suffix = computeBufferSha256(Buffer.from(slug, "utf8")).slice(0, 8);
  return `${slug.slice(0, MAX_KEY_LENGTH - suffix.length - 1)}-${suffix}`;
}

/** The pairing key for a human label: lower-case kebab-case. */
export function normalizeKey(text) {
  return capKey(slugify(text));
}

function joinKey(parts) {
  return capKey(parts.map(slugify).join("--"));
}

function stripPngExtension(name) {
  return name.replace(/\.png$/i, "");
}

function sortByName(entries) {
  return entries.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

function lstatOrNull(target) {
  try {
    return NodeFS.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function assertRegularFile(target, label) {
  const info = lstatOrNull(target);
  if (info === null) throw fail("missing-file", `${label} does not exist: ${target}`);
  if (info.isSymbolicLink()) {
    throw fail("symlink", `${label} is a symbolic link (${target}); import real files only.`);
  }
  if (!info.isFile()) throw fail("not-a-file", `${label} is not a regular file: ${target}`);
  return info;
}

function assertDirectory(target, label) {
  const info = lstatOrNull(target);
  if (info === null) throw fail("missing-file", `${label} does not exist: ${target}`);
  if (info.isSymbolicLink()) {
    throw fail("symlink", `${label} is a symbolic link (${target}); import real folders only.`);
  }
  if (!info.isDirectory()) throw fail("not-a-file", `${label} is not a folder: ${target}`);
}

function isInside(root, target) {
  const relative = NodePath.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

function assertNoSymlinkBetween(root, target, label) {
  let cursor = root;
  for (const segment of NodePath.relative(root, target).split(NodePath.sep)) {
    cursor = NodePath.join(cursor, segment);
    const info = lstatOrNull(cursor);
    if (info === null) throw fail("missing-file", `${label} does not exist: ${cursor}`);
    if (info.isSymbolicLink()) {
      throw fail("symlink", `${label} passes through a symbolic link (${cursor}).`);
    }
  }
}

/** Resolves a producer-declared relative path, refusing anything that leaves `root`. */
function resolveInside(root, relativePath, label) {
  const unsafe =
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    NodePath.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath) ||
    relativePath
      .split("/")
      .some((segment) => segment === ".." || segment === "." || segment === "");
  if (unsafe) {
    throw fail(
      "path-traversal",
      `${label} must be a plain relative path inside its folder; got ${JSON.stringify(relativePath)}.`,
    );
  }
  const resolvedRoot = NodePath.resolve(root);
  const target = NodePath.resolve(resolvedRoot, relativePath);
  if (!isInside(resolvedRoot, target)) {
    throw fail("path-traversal", `${label} escapes ${resolvedRoot}: ${relativePath}`);
  }
  assertNoSymlinkBetween(resolvedRoot, target, label);
  return target;
}

function readJson(filePath, label) {
  const info = assertRegularFile(filePath, label);
  if (info.size > MAX_JSON_BYTES) {
    throw fail(
      "invalid-manifest",
      `${label} is ${info.size} bytes, over the ${MAX_JSON_BYTES} byte limit.`,
    );
  }
  try {
    return JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw fail("invalid-manifest", `${label} is not valid JSON (${filePath}).`, { cause: error });
  }
}

function scanPngDirectory(root) {
  const entries = sortByName(NodeFS.readdirSync(root, { withFileTypes: true }));
  const paths = [];
  for (const entry of entries) {
    const target = NodePath.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw fail("symlink", `${target} is a symbolic link; import real files only.`);
    }
    if (entry.isFile() && /\.png$/i.test(entry.name)) paths.push(target);
  }
  return paths;
}

function walkPngFiles(root) {
  const found = [];
  const visit = (directory, segments) => {
    if (segments.length > MAX_SCAN_DEPTH) return;
    for (const entry of sortByName(NodeFS.readdirSync(directory, { withFileTypes: true }))) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw fail("symlink", `${target} is a symbolic link; import real files only.`);
      }
      if (entry.isDirectory()) visit(target, [...segments, entry.name]);
      else if (entry.isFile() && /\.png$/i.test(entry.name)) {
        found.push({ segments: [...segments, entry.name], filePath: target });
      }
    }
  };
  visit(root, []);
  return found;
}

// ---------------------------------------------------------------------------
// Revisions, environments, builds
// ---------------------------------------------------------------------------

function assertGitSha(value, label) {
  if (typeof value !== "string" || !GIT_SHA_PATTERN.test(value)) {
    throw fail("invalid-sha", `${label} must be a 40-character lowercase git SHA.`);
  }
  return value;
}

function validDigest(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw fail("invalid-manifest", `${label} must be 64 lowercase hex characters.`);
  }
  return value;
}

/**
 * The producer's own SHA attestation and the operator's `--sha` must agree; an import
 * with neither has no revision to record.
 */
function resolveRevision({ attested, fallbackSha, label }) {
  if (fallbackSha !== undefined) assertGitSha(fallbackSha, "The --sha value");
  const attestedSha = attested?.sha;
  if (attestedSha === undefined || attestedSha === null) {
    if (fallbackSha === undefined) {
      throw fail(
        "sha-required",
        `${label} records no git SHA, so pass --sha (or --before-sha/--after-sha) to say which revision it shows.`,
      );
    }
    return { sha: fallbackSha };
  }
  assertGitSha(attestedSha, label);
  if (fallbackSha !== undefined && fallbackSha !== attestedSha) {
    throw fail(
      "sha-contradiction",
      `${label} attests ${attestedSha}, but ${fallbackSha} was passed; they must agree.`,
    );
  }
  return {
    sha: attestedSha,
    ...(attested.dirty === true ? { dirty: true } : {}),
    ...(attested.patchSha256 === undefined ? {} : { patchSha256: attested.patchSha256 }),
  };
}

function makeEnvironment({ os, arch, chromiumVersion, dpr, device, osVersion, electronVersion }) {
  const chromium = cleanString(chromiumVersion);
  const deviceName = cleanString(device);
  const version = cleanString(osVersion);
  const electron = cleanString(electronVersion);
  return {
    os: cleanString(os) ?? UNKNOWN,
    arch: cleanString(arch) ?? UNKNOWN,
    ...(chromium === undefined ? {} : { chromiumVersion: chromium }),
    dpr: positiveNumber(dpr) ?? 1,
    ...(deviceName === undefined ? {} : { device: deviceName }),
    ...(version === undefined ? {} : { osVersion: version }),
    ...(electron === undefined ? {} : { electronVersion: electron }),
  };
}

function parseBuild(build, label) {
  if (build === undefined || build === null) return undefined;
  if (!isRecord(build) || !BUILD_CORRESPONDENCE.includes(build.correspondence)) {
    throw fail(
      "invalid-manifest",
      `${label}.correspondence must be one of ${BUILD_CORRESPONDENCE.join(", ")}.`,
    );
  }
  const receiptSha256 = validDigest(build.receiptSha256, `${label}.receiptSha256`);
  if (build.correspondence === "receipt-matched" && receiptSha256 === undefined) {
    throw fail("invalid-manifest", `${label} claims a receipt match without a receiptSha256.`);
  }
  const nativeFingerprint = cleanString(build.nativeFingerprint);
  return {
    correspondence: build.correspondence,
    ...(receiptSha256 === undefined ? {} : { receiptSha256 }),
    ...(nativeFingerprint === undefined ? {} : { nativeFingerprint }),
  };
}

function parseCoverageLimits(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => cleanString(entry) !== undefined)) {
    throw fail("invalid-manifest", `${label} must be a list of non-empty statements.`);
  }
  return value.map((entry) => entry.trim());
}

// ---------------------------------------------------------------------------
// Capture verification
// ---------------------------------------------------------------------------

async function verifyPng(filePath, { declaredSha256, label }) {
  assertRegularFile(filePath, label);
  if (!/\.png$/i.test(filePath)) {
    throw fail("invalid-png", `${label} is not a .png file: ${filePath}`);
  }
  let info;
  try {
    info = await readPngInfo(filePath);
  } catch (error) {
    throw fail("invalid-png", `${label} is unusable: ${error.message}`, { cause: error });
  }
  const sha256 = await computeFileSha256(filePath);
  if (declaredSha256 !== undefined && declaredSha256 !== sha256) {
    throw fail(
      "sha-mismatch",
      `${label} does not match the producer's SHA-256 (${sha256} on disk, ${declaredSha256} declared).`,
    );
  }
  return { sha256, bytes: info.bytes, width: info.width, height: info.height };
}

function deriveViewport(declared, pixels, dpr) {
  const width = positiveInteger(declared?.width);
  const height = positiveInteger(declared?.height);
  if (width !== undefined && height !== undefined) return { width, height };
  return {
    width: Math.max(1, Math.round(pixels.width / dpr)),
    height: Math.max(1, Math.round(pixels.height / dpr)),
  };
}

/** Verifies every capture file and returns the normalized side record. */
async function finalizeSide({
  source,
  tier,
  revision,
  build,
  environment,
  coverageLimits,
  specs,
  videos,
}) {
  if (specs.length === 0) {
    throw fail("no-captures", `The ${source} import found no PNG captures.`);
  }
  const seen = new Map();
  const captures = [];
  for (const spec of specs) {
    if (!KEY_PATTERN.test(spec.key)) {
      throw fail(
        "invalid-capture-name",
        `${JSON.stringify(spec.label)} does not yield a usable pairing key.`,
      );
    }
    if (seen.has(spec.key)) {
      throw fail(
        "duplicate-key",
        `Two captures map to the pairing key "${spec.key}" (${seen.get(spec.key)} and ${spec.filePath}).`,
      );
    }
    seen.set(spec.key, spec.filePath);
    const verified = await verifyPng(spec.filePath, {
      declaredSha256: spec.declaredSha256,
      label: `Capture "${spec.label}"`,
    });
    if (
      spec.declaredDimensions !== undefined &&
      (spec.declaredDimensions.width !== verified.width ||
        spec.declaredDimensions.height !== verified.height)
    ) {
      throw fail(
        "dimension-mismatch",
        `Capture "${spec.label}" is ${verified.width}x${verified.height} on disk but the producer declared ${spec.declaredDimensions.width}x${spec.declaredDimensions.height}.`,
      );
    }
    const scale = positiveNumber(spec.scale);
    captures.push({
      key: spec.key,
      label: spec.label,
      title: spec.title,
      filePath: spec.filePath,
      theme: spec.theme,
      viewport: deriveViewport(spec.viewport, verified, scale ?? environment.dpr),
      ...(scale === undefined ? {} : { scale }),
      sha256: verified.sha256,
      bytes: verified.bytes,
      width: verified.width,
      height: verified.height,
      ...(spec.recordingPath === undefined ? {} : { recordingPath: spec.recordingPath }),
      keyFromFilename: spec.keyFromFilename === true,
    });
  }
  return {
    source,
    tier,
    revision,
    ...(build === undefined ? {} : { build }),
    environment,
    coverageLimits,
    captures,
    ...(videos === undefined || videos.length === 0 ? {} : { videos }),
  };
}

// ---------------------------------------------------------------------------
// Producer adapters
// ---------------------------------------------------------------------------

function parsePortableSide({ doc, manifestFile, source, fallbackSha }) {
  const tiers = TIERS_BY_SOURCE[source];
  const tier = doc.tier ?? tiers[0];
  if (!tiers.includes(tier)) {
    throw fail(
      "invalid-manifest",
      `A ${source} side manifest may declare tier ${tiers.join(" or ")}, not ${JSON.stringify(doc.tier)}.`,
    );
  }
  if (doc.revision !== undefined && !isRecord(doc.revision)) {
    throw fail("invalid-manifest", "revision must be an object with a sha.");
  }
  const revision = resolveRevision({
    attested:
      doc.revision === undefined
        ? undefined
        : {
            sha: doc.revision.sha,
            dirty: doc.revision.dirty,
            patchSha256: validDigest(doc.revision.patchSha256, "revision.patchSha256"),
          },
    fallbackSha,
    label: "The side manifest",
  });
  if (!Array.isArray(doc.captures) || doc.captures.length === 0) {
    throw fail("no-captures", "The side manifest lists no captures.");
  }
  const root = NodePath.dirname(manifestFile);
  const environment = makeEnvironment(isRecord(doc.environment) ? doc.environment : {});
  const specs = doc.captures.map((capture, index) => {
    const label = `captures[${index}]`;
    if (!isRecord(capture)) throw fail("invalid-manifest", `${label} must be an object.`);
    const filePath = resolveInside(root, capture.file, `${label}.file`);
    const declaredLabel = cleanString(capture.label);
    let key;
    if (capture.key !== undefined) {
      if (typeof capture.key !== "string" || !KEY_PATTERN.test(capture.key)) {
        throw fail("invalid-manifest", `${label}.key must be lower-case kebab-case.`);
      }
      key = capture.key;
    } else {
      key = normalizeKey(declaredLabel ?? stripPngExtension(NodePath.basename(capture.file)));
    }
    const name = declaredLabel ?? stripPngExtension(NodePath.basename(capture.file));
    return {
      key,
      label: name,
      title: cleanString(capture.title) ?? name,
      filePath,
      theme: cleanString(capture.theme) ?? "default",
      viewport: isRecord(capture.viewport) ? capture.viewport : undefined,
      scale: capture.scale,
      declaredSha256: validDigest(capture.sha256, `${label}.sha256`),
      recordingPath:
        capture.recording === undefined
          ? undefined
          : resolveInside(root, capture.recording, `${label}.recording`),
      keyFromFilename: capture.key === undefined && declaredLabel === undefined,
    };
  });
  return finalizeSide({
    source,
    tier,
    revision,
    build: parseBuild(doc.build, "build"),
    environment,
    coverageLimits: parseCoverageLimits(doc.coverageLimits, "coverageLimits"),
    specs,
  });
}

function nativeFingerprintFor(build) {
  const digests = {};
  for (const name of ["desktop", "server", "web", "boot"]) {
    const digest = build?.[name]?.sha256;
    if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) return undefined;
    digests[name] = digest;
  }
  return computeBufferSha256(Buffer.from(canonicalJson(digests), "utf8"));
}

function parseElectronSide({ doc, manifestFile, fallbackSha }) {
  if (doc.status !== "passed") {
    throw fail(
      "producer-not-passed",
      `The Electron run ${JSON.stringify(doc.runId)} ended ${JSON.stringify(doc.status)}, so its captures are not evidence.`,
    );
  }
  const dirty = doc.source?.dirty === true;
  const revision = resolveRevision({
    attested: {
      sha: doc.source?.head,
      dirty,
      ...(dirty
        ? { patchSha256: validDigest(doc.source?.patch?.sha256, "source.patch.sha256") }
        : {}),
    },
    fallbackSha,
    label: "The Electron manifest source.head",
  });
  if (!Array.isArray(doc.captures) || doc.captures.length === 0) {
    throw fail("no-captures", "The Electron manifest lists no captures.");
  }
  const root = NodePath.dirname(manifestFile);
  const scales = new Set(doc.captures.map((capture) => capture?.scale));
  if (scales.size !== 1 || positiveNumber([...scales][0]) === undefined) {
    throw fail(
      "mixed-scale",
      "The Electron captures do not share one device scale factor, so they are not one environment.",
    );
  }
  const runtime = isRecord(doc.runtime) ? doc.runtime : {};
  const platformRecorded =
    cleanString(runtime.os) !== undefined && cleanString(runtime.arch) !== undefined;
  const environment = makeEnvironment({
    os: runtime.os ?? "linux",
    arch: runtime.arch ?? "x64",
    chromiumVersion: runtime.chromiumVersion,
    dpr: [...scales][0],
    electronVersion: runtime.electronVersion,
  });
  const specs = doc.captures.map((capture, index) => {
    const label = `captures[${index}]`;
    if (!isRecord(capture) || !ELECTRON_CAPTURE_FILE.test(String(capture.file))) {
      throw fail("invalid-manifest", `${label}.file must be a plain <name>.png file name.`);
    }
    if (capture.theme !== "dark" && capture.theme !== "light") {
      throw fail("invalid-manifest", `${label}.theme must be dark or light.`);
    }
    const declaredSha256 = validDigest(capture.sha256, `${label}.sha256`);
    const name = cleanString(capture.name) ?? stripPngExtension(capture.file);
    return {
      key: normalizeKey(name),
      label: name,
      title: name,
      filePath: resolveInside(root, capture.file, `${label}.file`),
      theme: capture.theme,
      viewport: isRecord(capture.viewport) ? capture.viewport : undefined,
      scale: capture.scale,
      declaredSha256,
      declaredDimensions:
        positiveInteger(capture.width) !== undefined &&
        positiveInteger(capture.height) !== undefined
          ? { width: capture.width, height: capture.height }
          : undefined,
    };
  });
  const correspondence = doc.build?.sourceCorrespondence;
  const receiptMatched = correspondence?.status === "receipt-matched";
  const receiptSha256 = receiptMatched
    ? validDigest(correspondence.receipt?.sha256, "build.sourceCorrespondence.receipt.sha256")
    : undefined;
  if (receiptMatched && receiptSha256 === undefined) {
    throw fail("invalid-manifest", "The build claims a receipt match without a receipt digest.");
  }
  const nativeFingerprint = nativeFingerprintFor(doc.build);
  const notCovered = Array.isArray(doc.coverage?.notCovered)
    ? doc.coverage.notCovered.filter((entry) => cleanString(entry) !== undefined)
    : [];
  return finalizeSide({
    source: "electron",
    tier: "tier4-native",
    revision,
    build: {
      correspondence: receiptMatched ? "receipt-matched" : "unproved",
      ...(receiptSha256 === undefined ? {} : { receiptSha256 }),
      ...(nativeFingerprint === undefined ? {} : { nativeFingerprint }),
    },
    environment,
    coverageLimits: [
      ...(notCovered.length > 0
        ? [`Electron harness scope: not covered — ${notCovered.join(", ")}.`]
        : []),
      ...(platformRecorded
        ? []
        : ["The Electron runtime platform was not recorded; Linux x64 is assumed."]),
    ],
    specs,
  });
}

function resolveProofPath(raw, jsonDir, stem, label) {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) {
    throw fail("path-traversal", `${label} must be a non-empty path.`);
  }
  const sideRoot = NodePath.join(jsonDir, stem);
  const candidate = NodePath.isAbsolute(raw)
    ? NodePath.resolve(raw)
    : NodePath.resolve(jsonDir, raw);
  if (isInside(sideRoot, candidate)) {
    assertNoSymlinkBetween(sideRoot, candidate, label);
    return candidate;
  }
  // A proof moved off the machine that wrote it keeps absolute paths from that machine;
  // relocate what follows the side folder, and refuse anything that cannot be.
  const marker = `/${stem}/`;
  const index = raw.lastIndexOf(marker);
  if (index >= 0) return resolveInside(sideRoot, raw.slice(index + marker.length), label);
  throw fail("path-traversal", `${label} is outside the proof's ${stem} folder: ${raw}`);
}

function parseScenarioProofSide({ doc, manifestFile, fallbackSha, platform }) {
  if (doc.status !== "passed" && doc.status !== "failed") {
    throw fail(
      "producer-not-usable",
      `The scenario ran with status ${JSON.stringify(doc.status)}, which says nothing about the behavior.`,
    );
  }
  const stem = NodePath.basename(manifestFile).replace(/\.json$/i, "");
  const jsonDir = NodePath.dirname(manifestFile);
  const revision = resolveRevision({
    attested: { sha: doc.sha },
    fallbackSha,
    label: "The scenario proof sha",
  });
  if (!Array.isArray(doc.captures) || doc.captures.length === 0) {
    throw fail("no-captures", "The scenario proof lists no screenshots.");
  }
  const native = (doc.platform ?? doc.target ?? platform) === "ios";
  const specs = doc.captures.map((raw, index) => {
    const filePath = resolveProofPath(raw, jsonDir, stem, `captures[${index}]`);
    // Only this adapter strips the run's 001- step ordinal, so the same step pairs across runs.
    const label = stripPngExtension(NodePath.basename(filePath)).replace(/^\d+-/, "");
    return {
      key: normalizeKey(label),
      label,
      title: label.replaceAll("-", " "),
      filePath,
      theme: "default",
      keyFromFilename: false,
    };
  });
  const videos = (Array.isArray(doc.videos) ? doc.videos : []).map((raw, index) => {
    const videoPath = resolveProofPath(raw, jsonDir, stem, `videos[${index}]`);
    assertRegularFile(videoPath, `videos[${index}]`);
    return videoPath;
  });
  const title = cleanString(doc.title);
  const declaredEnvironment = isRecord(doc.environment) ? doc.environment : {};
  return finalizeSide({
    source: "scenario-proof",
    tier: native ? "tier4-native" : "tier2-full-e2e",
    revision,
    environment: makeEnvironment({
      ...declaredEnvironment,
      os: declaredEnvironment.os ?? (native ? "ios" : undefined),
    }),
    coverageLimits: [
      `Scenario${title === undefined ? "" : ` "${title}"`} ended ${doc.status} on revision ${revision.sha.slice(0, 7)}.`,
    ],
    specs,
    videos,
  });
}

function parseManifestSide({ source, manifestFile, fallbackSha, platform }) {
  const doc = readJson(manifestFile, "The side manifest");
  if (isRecord(doc) && doc.schema === IMPORT_SIDE_SCHEMA) {
    return parsePortableSide({ doc, manifestFile, source, fallbackSha });
  }
  if (source === "electron" && isRecord(doc) && doc.schema === ELECTRON_SCHEMA) {
    return parseElectronSide({ doc, manifestFile, fallbackSha });
  }
  if (
    source === "scenario-proof" &&
    isRecord(doc) &&
    typeof doc.sha === "string" &&
    Array.isArray(doc.captures)
  ) {
    return parseScenarioProofSide({ doc, manifestFile, fallbackSha, platform });
  }
  throw fail(
    "invalid-manifest",
    `${manifestFile} is not a ${IMPORT_SIDE_SCHEMA} manifest${source === "electron" ? ` or a ${ELECTRON_SCHEMA} manifest` : ""}${source === "scenario-proof" ? " or a scenario proof side JSON" : ""}.`,
  );
}

function loadScannedSide({ source, paths, fallbackSha }) {
  if (paths.length === 0) throw fail("no-captures", `The ${source} import found no PNG files.`);
  const revision = resolveRevision({
    attested: undefined,
    fallbackSha,
    label: `The ${source} capture set`,
  });
  return finalizeSide({
    source,
    tier: TIERS_BY_SOURCE[source][0],
    revision,
    environment: makeEnvironment({}),
    coverageLimits: [
      "The capture environment (renderer, OS and pixel density) was not recorded for this import.",
    ],
    specs: paths.map((filePath) => {
      const label = stripPngExtension(NodePath.basename(filePath));
      return {
        key: normalizeKey(label),
        label,
        title: label,
        filePath,
        theme: "default",
        keyFromFilename: true,
      };
    }),
  });
}

function inferMobileOs(device) {
  if (/ios|iphone|ipad|apple/i.test(device)) return "ios";
  if (/android|pixel|galaxy|google|play|tablet|phone/i.test(device)) return "android";
  return UNKNOWN;
}

function loadMobileShowcaseSide({ root, fallbackSha }) {
  const revision = resolveRevision({
    attested: undefined,
    fallbackSha,
    label: "The mobile showcase output",
  });
  const devices = new Set();
  const specs = [];
  for (const { segments, filePath } of walkPngFiles(root)) {
    // <device...>/<appearance>/<theme>/<scene>.png; the device may itself be nested.
    if (segments.length < 4) continue;
    const scene = stripPngExtension(segments.at(-1));
    const theme = segments.at(-2);
    const appearance = segments.at(-3);
    if (appearance !== "light" && appearance !== "dark") continue;
    const device = segments.slice(0, -3).join("/");
    devices.add(device);
    specs.push({
      key: joinKey([device, appearance, theme, scene]),
      label: `${device} ${appearance} ${theme} ${scene}`,
      title: `${scene} · ${device} · ${appearance} ${theme}`,
      filePath,
      theme: appearance,
      keyFromFilename: false,
    });
  }
  const deviceList = [...devices].toSorted();
  const osList = [...new Set(deviceList.map(inferMobileOs))].toSorted();
  return finalizeSide({
    source: "mobile-showcase",
    tier: "tier4-native",
    revision,
    environment: makeEnvironment({
      os: osList.join("+"),
      dpr: 1,
      device: deviceList.join(","),
    }),
    coverageLimits: [
      "Mobile showcase captures are store-sized device screenshots; viewport sizes are PNG pixel dimensions.",
    ],
    specs,
  });
}

function readAuditSidecar(sidecarPath, { platform, screen }) {
  if (lstatOrNull(sidecarPath) === null) return undefined;
  const audit = readJson(sidecarPath, `The audit sidecar for ${platform}/${screen}`);
  if (!isRecord(audit)) {
    throw fail("invalid-manifest", `${sidecarPath} must be a JSON object.`);
  }
  if (
    (audit.platform !== undefined && audit.platform !== platform) ||
    (audit.screen !== undefined && audit.screen !== screen)
  ) {
    throw fail(
      "audit-mismatch",
      `${sidecarPath} describes ${audit.platform}/${audit.screen}, not ${platform}/${screen}.`,
    );
  }
  return audit;
}

async function loadMobileAuditSide({ root, fallbackSha, platform }) {
  const revision = resolveRevision({
    attested: undefined,
    fallbackSha,
    label: "The mobile audit capture set",
  });
  if (platform !== undefined && platform !== "ios" && platform !== "android") {
    throw fail("invalid-options", "platform must be ios or android for a mobile-audit import.");
  }
  const available = ["ios", "android"].filter(
    (name) => lstatOrNull(NodePath.join(root, name)) !== null,
  );
  const platforms =
    platform === undefined ? available : available.filter((name) => name === platform);
  if (platforms.length === 0) {
    throw fail("no-captures", `${root} has no ios or android capture folder.`);
  }
  if (platforms.length > 1) {
    throw fail(
      "mixed-platforms",
      "The audit folder holds ios and android captures; pass platform to import one at a time.",
    );
  }
  const [platformName] = platforms;
  const platformDir = NodePath.join(root, platformName);
  assertDirectory(platformDir, `The ${platformName} audit folder`);
  const specs = [];
  const densities = new Set();
  for (const entry of sortByName(NodeFS.readdirSync(platformDir, { withFileTypes: true }))) {
    const target = NodePath.join(platformDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw fail("symlink", `${target} is a symbolic link; import real files only.`);
    }
    // Annotated diff sheets are reports, not captures; the clean original is the evidence.
    if (
      !entry.isFile() ||
      !/\.png$/i.test(entry.name) ||
      /\.(annotated|diff)\.png$/i.test(entry.name)
    ) {
      continue;
    }
    const screen = stripPngExtension(entry.name);
    const audit = readAuditSidecar(NodePath.join(platformDir, `${screen}.audit.json`), {
      platform: platformName,
      screen,
    });
    const density = positiveNumber(audit?.pixelDensity);
    if (density !== undefined) densities.add(density);
    const width = positiveInteger(Math.round(audit?.viewport?.width));
    const height = positiveInteger(Math.round(audit?.viewport?.height));
    specs.push({
      key: joinKey([platformName, screen]),
      label: `${platformName} ${screen}`,
      title: `${platformName} · ${screen}`,
      filePath: target,
      theme: "default",
      viewport: width !== undefined && height !== undefined ? { width, height } : undefined,
      scale: density,
      keyFromFilename: false,
    });
  }
  if (densities.size > 1) {
    throw fail("mixed-scale", "The audit captures do not share one pixel density.");
  }
  return finalizeSide({
    source: "mobile-audit",
    tier: "tier4-native",
    revision,
    environment: makeEnvironment({ os: platformName, dpr: [...densities][0] }),
    coverageLimits: [
      "Mobile audit captures are the clean device screenshots; the annotated audit findings are not part of this evidence.",
    ],
    specs,
  });
}

/**
 * Parses one producer's output into the normalized side record: the revision it
 * shows, its build and environment, its coverage limits, and its verified captures.
 *
 * Give exactly one of `manifestPath`, `dir` or `files`. `platform` selects the
 * mobile-audit folder, or marks a scenario proof as an iOS (Tier 4) run.
 */
export async function loadImportedSide(options = {}) {
  const { source, dir, manifestPath, files, fallbackSha, platform } = options;
  assertSource(source);
  const fileList = Array.isArray(files) && files.length > 0 ? files : undefined;
  const inputs = [manifestPath !== undefined, dir !== undefined, fileList !== undefined].filter(
    Boolean,
  ).length;
  if (inputs !== 1) {
    throw fail(
      "invalid-options",
      `Give exactly one of a manifest, a directory or file paths for the ${source} import.`,
    );
  }

  if (manifestPath !== undefined) {
    return parseManifestSide({
      source,
      manifestFile: NodePath.resolve(manifestPath),
      fallbackSha,
      platform,
    });
  }
  if (fileList !== undefined) {
    if (source !== "preview" && source !== "agent-device") {
      throw fail(
        "invalid-options",
        "Explicit --file paths are only accepted for preview and agent-device imports.",
      );
    }
    return loadScannedSide({
      source,
      paths: fileList.map((file) => NodePath.resolve(file)),
      fallbackSha,
    });
  }

  const root = NodePath.resolve(dir);
  assertDirectory(root, `The ${source} folder`);
  switch (source) {
    case "electron":
      return parseManifestSide({
        source,
        manifestFile: NodePath.join(root, "manifest.json"),
        fallbackSha,
        platform,
      });
    case "mobile-showcase":
      return loadMobileShowcaseSide({ root, fallbackSha });
    case "mobile-audit":
      return loadMobileAuditSide({ root, fallbackSha, platform });
    case "scenario-proof":
      throw fail(
        "invalid-options",
        "A scenario-proof import needs the side JSON (scripts/.e2e/prove/base.json or head.json) as its manifest.",
      );
    default:
      return loadScannedSide({ source, paths: scanPngDirectory(root), fallbackSha });
  }
}

// ---------------------------------------------------------------------------
// Bundle building
// ---------------------------------------------------------------------------

async function describeAsset(bundleDir, relativePath) {
  const absolutePath = NodePath.join(bundleDir, relativePath);
  const info = await readPngInfo(absolutePath, { allowFlat: true });
  return {
    relativePath,
    sha256: await computeFileSha256(absolutePath),
    bytes: info.bytes,
    width: info.width,
    height: info.height,
  };
}

async function copyVerified(capture, targetPath) {
  await NodeFSP.copyFile(capture.filePath, targetPath);
  if ((await computeFileSha256(targetPath)) !== capture.sha256) {
    throw fail(
      "changed-during-import",
      `Capture "${capture.label}" changed on disk while it was being imported.`,
    );
  }
}

function comparableField(value) {
  return value === undefined || value === UNKNOWN ? undefined : value;
}

function assertEnvironmentParity(before, after) {
  for (const field of ENVIRONMENT_PARITY_FIELDS) {
    const left = comparableField(before.environment[field]);
    const right = comparableField(after.environment[field]);
    if (left !== undefined && right !== undefined && left !== right) {
      throw fail(
        "environment-mismatch",
        `The two sides were captured in different environments (${field}: ${left} vs ${right}), so their pixels are not comparable.`,
      );
    }
  }
}

function assertStablePairingNames(side, sideName) {
  for (const capture of side.captures) {
    if (capture.keyFromFilename && RANDOM_CAPTURE_NAME.test(NodePath.basename(capture.filePath))) {
      throw fail(
        "unstable-capture-names",
        `The ${sideName} capture ${NodePath.basename(capture.filePath)} has an auto-generated name that differs on every run, so it cannot pair with the other side. Pass a ${IMPORT_SIDE_SCHEMA} manifest that gives each capture a stable label.`,
      );
    }
  }
}

function metricsRecord(metrics) {
  return {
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
}

async function buildFrame({ bundleDir, key, afterCapture, beforeCapture, context }) {
  const frameId = key;
  const directory = `frames/${frameId}`;
  const absoluteDirectory = NodePath.join(bundleDir, directory);
  await NodeFSP.mkdir(absoluteDirectory, { recursive: true });

  const afterPath = NodePath.join(absoluteDirectory, "after.png");
  await copyVerified(afterCapture, afterPath);
  const frame = {
    frameId,
    scenarioId: context.source,
    baseFrameKey: key,
    title: afterCapture.title,
    theme: afterCapture.theme,
    viewport: afterCapture.viewport,
    anchorLabel: null,
    metrics: null,
  };

  let outcome = "head-only";
  let beforePath = null;
  let metrics = null;
  if (beforeCapture !== null) {
    if (beforeCapture.theme !== afterCapture.theme) {
      throw fail(
        "theme-mismatch",
        `Capture "${key}" is ${beforeCapture.theme} on the base and ${afterCapture.theme} on the head, so the two are not comparable.`,
      );
    }
    beforePath = NodePath.join(absoluteDirectory, "before.png");
    await copyVerified(beforeCapture, beforePath);
    metrics = await comparePngFiles(
      beforePath,
      afterPath,
      NodePath.join(absoluteDirectory, "diff.png"),
    );
    outcome = metrics.changedPixels === 0 ? "unchanged" : "paired";
  } else if (context.mode === "source-diff") {
    frame.anchorLabel = BASE_UNAVAILABLE_LABEL;
  }
  frame.outcome = outcome;
  if (metrics !== null) {
    frame.metrics = metricsRecord(metrics);
    frame.changedPixels = metrics.changedPixels;
    frame.diffRatio = metrics.diffRatio;
  }

  if (outcome !== "unchanged") {
    await composeComparisonSheet({
      beforePath,
      afterPath,
      outPath: NodePath.join(absoluteDirectory, "sheet.png"),
      title: frame.title,
      frameId,
      theme: frame.theme,
      viewport: frame.viewport,
      dpr: context.dpr,
      tier: context.tier,
      mode: context.mode,
      beforeSha: context.beforeSha,
      afterSha: context.afterSha,
      outcome,
      anchorLabel: frame.anchorLabel ?? undefined,
      diffRatio: metrics?.diffRatio,
      changedPixels: metrics?.changedPixels,
    });
    frame.sheet = await describeAsset(bundleDir, `${directory}/sheet.png`);
  }
  frame.after = await describeAsset(bundleDir, `${directory}/after.png`);
  if (beforePath !== null) {
    frame.before = await describeAsset(bundleDir, `${directory}/before.png`);
  }
  if (metrics !== null && metrics.diffWritten) {
    frame.diff = {
      ...(await describeAsset(bundleDir, `${directory}/diff.png`)),
      changedPixels: metrics.changedPixels,
      diffRatio: metrics.diffRatio,
    };
  }
  return frame;
}

function shortSha(sha) {
  return String(sha).slice(0, 7);
}

function describeBuild(sideName, side) {
  const lines = [];
  if (side.build !== undefined) {
    lines.push(
      side.build.correspondence === "receipt-matched"
        ? `${sideName} build matches its source by operator receipt ${side.build.receiptSha256.slice(0, 12)}; this is not an embedded commit identity.`
        : `${sideName} build-to-source correspondence is unproved: no qualified receipt, so the build is identified only by its output digests.`,
    );
  }
  if (side.revision.dirty === true) {
    lines.push(
      `${sideName} revision ${shortSha(side.revision.sha)} has uncommitted changes${side.revision.patchSha256 === undefined ? "" : ` (patch ${side.revision.patchSha256.slice(0, 12)})`}.`,
    );
  }
  return lines;
}

function composeCoverageLimits({ source, tier, mode, before, after, extra }) {
  const limits = [
    `Imported ${SOURCE_LABELS[source]} evidence (${tier}); the images are the producer's own PNGs, compared here by pixel and never re-rendered.`,
  ];
  if (mode === "single-revision") {
    limits.push(
      "Single-revision evidence: there is no base capture, so these frames show one revision and no before/after difference.",
    );
  }
  limits.push(...describeBuild(mode === "source-diff" ? "Head" : "Captured", after));
  if (before !== null) limits.push(...describeBuild("Base", before));
  limits.push(...after.coverageLimits);
  if (before !== null) limits.push(...before.coverageLimits);
  limits.push(...extra);
  return [...new Set(limits)];
}

function manifestEnvironment(source, environment) {
  return {
    os: environment.os,
    arch: environment.arch,
    chromiumVersion:
      environment.chromiumVersion ??
      (NATIVE_RENDERER_SOURCES.has(source) ? NATIVE_RENDERER : UNKNOWN),
    dpr: environment.dpr,
    ...(environment.device === undefined ? {} : { device: environment.device }),
    ...(environment.osVersion === undefined ? {} : { osVersion: environment.osVersion }),
    ...(environment.electronVersion === undefined
      ? {}
      : { electronVersion: environment.electronVersion }),
  };
}

async function assertUsableOutDirectory(outDir) {
  const info = lstatOrNull(outDir);
  if (info === null) return;
  if (!info.isDirectory() || (await NodeFSP.readdir(outDir)).length > 0) {
    throw fail(
      "out-dir-not-empty",
      `The output directory ${outDir} already exists and is not empty. Choose another --out.`,
    );
  }
}

async function resolvePrepareRecording(options, warnings) {
  if (typeof options.prepareRecording === "function") return options.prepareRecording;
  try {
    const loaded = await import("./video.mjs");
    if (typeof loaded.prepareMp4Recording === "function") return loaded.prepareMp4Recording;
    warnings.push("Recording omitted: video.mjs does not export prepareMp4Recording.");
  } catch (error) {
    warnings.push(`Recording omitted: the video module could not be loaded (${error.message}).`);
  }
  return null;
}

/**
 * One recording per frame. Precedence: the explicit recording, then a head-side
 * recording, then a base-side recording. A recording that cannot be prepared is
 * omitted with a warning; the frames stand without it.
 */
async function attachRecordings({ bundleDir, frames, jobs, options, warnings }) {
  if (jobs.length === 0) return;
  const prepareRecording = await resolvePrepareRecording(options, warnings);
  if (prepareRecording === null) return;
  const attached = new Set();
  for (const job of jobs) {
    const frame = frames.find((candidate) => candidate.frameId === job.key);
    if (frame === undefined) continue;
    if (attached.has(job.key)) {
      warnings.push(
        `Frame "${job.key}" already has a recording; the ${job.origin} recording was not attached.`,
      );
      continue;
    }
    const relativePath = `frames/${frame.frameId}/${RECORDING_FILE_NAME}`;
    const outPath = NodePath.join(bundleDir, relativePath);
    let result;
    try {
      await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
      result = await prepareRecording({
        inputPath: job.inputPath,
        outPath,
        ...(options.execFile === undefined ? {} : { execFile: options.execFile }),
      });
    } catch (error) {
      warnings.push(`Recording for "${job.key}" omitted: ${error.message}`);
      continue;
    }
    if (!result?.ok || !isRecord(result.video) || lstatOrNull(outPath) === null) {
      warnings.push(
        `Recording for "${job.key}" omitted: ${result?.omittedReason ?? "no playable MP4 was produced"}`,
      );
      continue;
    }
    const written = NodeFS.statSync(outPath);
    frame.video = {
      relativePath,
      sha256: result.video.sha256 ?? computeBufferSha256(NodeFS.readFileSync(outPath)),
      bytes: result.video.bytes ?? written.size,
      width: result.video.width,
      height: result.video.height,
      mediaType: result.video.mediaType ?? "video/mp4",
      codec: result.video.codec ?? "h264",
      durationMs: result.video.durationMs,
      side: job.side,
    };
    attached.add(job.key);
  }
}

function collectRecordingJobs({ options, frames, before, after, pairedKeys }) {
  const jobs = [];
  const explicit = options.recordingPath ?? after.videos?.[0];
  if (explicit !== undefined) {
    const inputPath = NodePath.resolve(explicit);
    assertRegularFile(inputPath, "The recording");
    let key = frames[0].frameId;
    if (options.recordingLabel !== undefined) {
      key = normalizeKey(options.recordingLabel);
      if (!frames.some((frame) => frame.frameId === key)) {
        throw fail(
          "unknown-recording-label",
          `The recording label ${JSON.stringify(options.recordingLabel)} matches no frame (${frames.map((frame) => frame.frameId).join(", ")}).`,
        );
      }
    }
    jobs.push({ key, inputPath, side: "after", origin: "explicit" });
  }
  for (const capture of after.captures) {
    if (capture.recordingPath !== undefined) {
      jobs.push({
        key: capture.key,
        inputPath: capture.recordingPath,
        side: "after",
        origin: "head",
      });
    }
  }
  if (before !== null) {
    for (const capture of before.captures) {
      if (capture.recordingPath !== undefined && pairedKeys.has(capture.key)) {
        jobs.push({
          key: capture.key,
          inputPath: capture.recordingPath,
          side: "before",
          origin: "base",
        });
      }
    }
  }
  return jobs;
}

function assertSingleRevisionOptions(options) {
  const beforeOptions = ["beforeDir", "beforeManifest", "beforeFiles", "beforeSha"].filter(
    (name) => options[name] !== undefined,
  );
  if (beforeOptions.length > 0) {
    throw fail(
      "invalid-options",
      `A single-revision import takes no base inputs (${beforeOptions.join(", ")}).`,
    );
  }
}

function pickShaOption(...candidates) {
  const defined = [...new Set(candidates.filter((value) => value !== undefined))];
  if (defined.length > 1) {
    throw fail(
      "sha-contradiction",
      `Conflicting SHA values were passed: ${defined.join(", ")}.`,
    );
  }
  return defined[0];
}

/**
 * Imports Tier 3/4 evidence into a verified bundle at `outDir`.
 *
 * `mode: "source-diff"` pairs a base side with a head side by capture key;
 * `mode: "single-revision"` records one revision's captures as neutral head-only
 * frames. In source-diff mode `dir`, `manifest`, `files` and `sha` are the head
 * side's defaults. `execFile` is passed to the video preparer; `prepareRecording`
 * replaces it entirely (a test seam).
 */
export async function importVisualBundle(options = {}) {
  const { source, mode = "single-revision", outDir } = options;
  assertSource(source);
  if (mode !== "source-diff" && mode !== "single-revision") {
    throw fail("invalid-options", `mode must be source-diff or single-revision, not ${mode}.`);
  }
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw fail("invalid-options", "outDir is required.");
  }
  const extraCoverage = options.coverageLimits ?? [];
  if (!Array.isArray(extraCoverage) || !extraCoverage.every((entry) => cleanString(entry))) {
    throw fail("invalid-options", "coverageLimits must be a list of non-empty statements.");
  }
  const finalDir = NodePath.resolve(outDir);
  await assertUsableOutDirectory(finalDir);

  const sharedPlatform = options.platform;
  const headSha = pickShaOption(options.sha, options.afterSha);
  const after = await loadImportedSide({
    source,
    dir: options.afterDir ?? options.dir,
    manifestPath: options.afterManifest ?? options.manifest,
    files: options.afterFiles ?? options.files,
    fallbackSha: headSha,
    platform: sharedPlatform,
  });
  let before = null;
  if (mode === "source-diff") {
    before = await loadImportedSide({
      source,
      dir: options.beforeDir,
      manifestPath: options.beforeManifest,
      files: options.beforeFiles,
      fallbackSha: options.beforeSha,
      platform: sharedPlatform,
    });
    if (before.revision.sha === after.revision.sha) {
      throw fail(
        "identical-revisions",
        `A source-diff import needs different base and head revisions; both are ${before.revision.sha}.`,
      );
    }
    if (before.tier !== after.tier) {
      throw fail("tier-mismatch", `The base is ${before.tier} but the head is ${after.tier}.`);
    }
    assertEnvironmentParity(before, after);
    // Auto-generated names only matter when two sides must pair by name.
    assertStablePairingNames(before, "base");
    assertStablePairingNames(after, "head");
  } else {
    assertSingleRevisionOptions(options);
  }

  const warnings = [];
  const beforeByKey = new Map(before?.captures.map((capture) => [capture.key, capture]) ?? []);
  const pairedKeys = new Set();
  const plan = after.captures.map((capture) => {
    const counterpart = beforeByKey.get(capture.key) ?? null;
    if (counterpart !== null) pairedKeys.add(capture.key);
    return { key: capture.key, afterCapture: capture, beforeCapture: counterpart };
  });
  if (mode === "source-diff") {
    if (pairedKeys.size === 0) {
      throw fail(
        "no-pairs",
        `No capture appears on both sides (base: ${before.captures.map((capture) => capture.key).join(", ")}; head: ${after.captures.map((capture) => capture.key).join(", ")}), so there is nothing to compare.`,
      );
    }
    for (const capture of before.captures) {
      if (!pairedKeys.has(capture.key)) {
        warnings.push(
          `Base capture "${capture.key}" has no head counterpart and is not shown; a coverage gap.`,
        );
      }
    }
  }

  const scratchRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), BUNDLE_SCRATCH_PREFIX));
  try {
    const bundleDir = NodePath.join(scratchRoot, "bundle");
    await NodeFSP.mkdir(bundleDir, { recursive: true });
    const context = {
      source,
      mode,
      tier: after.tier,
      dpr: after.environment.dpr,
      beforeSha: before?.revision.sha ?? null,
      afterSha: after.revision.sha,
    };
    const frames = [];
    for (const entry of plan) {
      frames.push(await buildFrame({ bundleDir, ...entry, context }));
    }
    await attachRecordings({
      bundleDir,
      frames,
      jobs: collectRecordingJobs({ options, frames, before, after, pairedKeys }),
      options,
      warnings,
    });

    const importSource = {
      producer: source,
      ...(after.build === undefined
        ? {}
        : {
            buildCorrespondence: after.build.correspondence,
            ...(after.build.receiptSha256 === undefined
              ? {}
              : { receiptSha256: after.build.receiptSha256 }),
            ...(after.build.nativeFingerprint === undefined
              ? {}
              : { nativeFingerprint: after.build.nativeFingerprint }),
          }),
    };
    let manifest = buildManifest({
      mode,
      tier: after.tier,
      revisions: {
        before: before === null ? null : before.revision,
        after: after.revision,
        camera: null,
      },
      environment: manifestEnvironment(source, after.environment),
      coverageLimits: composeCoverageLimits({
        source,
        tier: after.tier,
        mode,
        before,
        after,
        extra: extraCoverage.map((entry) => entry.trim()),
      }),
      frames,
      generatedAt: options.generatedAt,
      importSource,
    });
    if (manifest.importSource === undefined) manifest = { ...manifest, importSource };
    const validation = validateManifest(manifest);
    if (!validation.ok) throw new ManifestValidationError(validation.errors);

    const manifestFile = NodePath.join(bundleDir, "manifest.json");
    await NodeFSP.writeFile(manifestFile, serializeManifest(manifest), "utf8");
    await buildCompareHtml({
      manifest,
      bundleDir,
      outPath: NodePath.join(bundleDir, "compare.html"),
    });

    await NodeFSP.mkdir(NodePath.dirname(finalDir), { recursive: true });
    await NodeFSP.cp(bundleDir, finalDir, { recursive: true });
    return {
      manifest,
      bundleDir: finalDir,
      manifestPath: NodePath.join(finalDir, "manifest.json"),
      compareHtmlPath: NodePath.join(finalDir, "compare.html"),
      warnings,
    };
  } finally {
    await NodeFSP.rm(scratchRoot, { recursive: true, force: true });
  }
}
