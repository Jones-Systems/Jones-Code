import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

export const SCHEMA_VERSION = "jones-pr-visual-evidence/v1";
export const SIDE_RESULT_SCHEMA = "jones-pr-visual-side-result/v1";
export const VISUALS_MARKER_START_PREFIX = "<!-- jones-visual-evidence:begin";
export const VISUALS_MARKER_END = "<!-- jones-visual-evidence:end -->";
export const EVIDENCE_COMMENT_MARKER_PREFIX = "<!-- jones-visual-evidence-record";

export const MANIFEST_MODES = Object.freeze(["source-diff", "single-revision"]);
export const MANIFEST_TIERS = Object.freeze([
  "tier1-web-vitest",
  "tier2-full-e2e",
  "tier3-preview",
  "tier4-native",
]);
export const FRAME_OUTCOMES = Object.freeze(["paired", "anchored", "head-only", "unchanged"]);
export const ASSET_KINDS = Object.freeze(["sheet", "before", "after", "diff"]);
// An optional MP4 clip rides beside the PNG assets, so it is not an ASSET_KIND:
// GitHub gives video uploads no alt text and hosts them through their own carrier comment.
export const VIDEO_SIDES = Object.freeze(["before", "after"]);
export const VIDEO_MEDIA_TYPE = "video/mp4";
export const VIDEO_CODEC = "h264";
export const PROOF_MODES = Object.freeze(["diff", "bug-proof"]);
export const VIDEO_KEY_MARKER_PREFIX = "<!-- jones-visual-video";
export const VIDEO_CARRIER_MARKER_PREFIX = "<!-- jones-visual-evidence-video-carrier";

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const FRAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELATIVE_PATH_PATTERN = /^[^\0\\]+$/;
const HOSTED_URL_PATTERN = /^https:\/\/[^\s"'<>)]+$/;
const MAX_COMMENT_CHARACTERS = 60_000;
const MAX_COVERAGE_NOTE_CHARACTERS = 200;

export class ManifestValidationError extends Error {
  constructor(errors) {
    super(`Invalid PR visual manifest:\n- ${errors.join("\n- ")}`);
    this.name = "ManifestValidationError";
    this.errors = errors;
  }
}

export function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("end", () => {
      resolve(hash.digest("hex"));
    });
  });
}

export function computeBufferSha256(buffer) {
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex");
}

function canonicalize(value) {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("canonicalJson cannot encode a non-finite number.");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : canonicalize(entry)));
  }
  if (typeof value === "object") {
    if (typeof value.toJSON === "function") return canonicalize(value.toJSON());
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  throw new TypeError(`canonicalJson cannot encode a ${typeof value}.`);
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function prettyCanonicalJson(value) {
  return JSON.stringify(canonicalize(value), null, 2);
}

export function computeManifestDigest(manifest) {
  return computeBufferSha256(Buffer.from(canonicalJson(manifest), "utf8"));
}

export function computeBundleId(inputs) {
  return computeBufferSha256(Buffer.from(canonicalJson(inputs), "utf8")).slice(0, 8);
}

export function formatAttachAltKey(bundleId, frameId, kind) {
  return `pv:${String(bundleId).slice(0, 8)}:${frameId}:${kind}`;
}

export function formatVideoAltKey(bundleId, frameId) {
  return `pv:${String(bundleId).slice(0, 8)}:${frameId}:video`;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isSafeRelativePath(value) {
  if (!isNonEmptyString(value) || !RELATIVE_PATH_PATTERN.test(value)) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return !value.split("/").some((segment) => segment === ".." || segment === "" || segment === ".");
}

function validateAsset(asset, label, errors) {
  if (!isRecord(asset)) {
    errors.push(`${label} must be an asset descriptor object.`);
    return;
  }
  if (!isSafeRelativePath(asset.relativePath)) {
    errors.push(`${label}.relativePath must be a safe relative POSIX path.`);
  }
  if (typeof asset.sha256 !== "string" || !SHA256_PATTERN.test(asset.sha256)) {
    errors.push(`${label}.sha256 must be 64 lowercase hex characters.`);
  }
  for (const field of ["bytes", "width", "height"]) {
    if (!isPositiveInteger(asset[field]))
      errors.push(`${label}.${field} must be a positive integer.`);
  }
}

function validateVideo(video, label, errors) {
  if (!isRecord(video)) {
    errors.push(`${label} must be a video descriptor object.`);
    return;
  }
  if (!isSafeRelativePath(video.relativePath)) {
    errors.push(`${label}.relativePath must be a safe relative POSIX path.`);
  }
  if (typeof video.sha256 !== "string" || !SHA256_PATTERN.test(video.sha256)) {
    errors.push(`${label}.sha256 must be 64 lowercase hex characters.`);
  }
  for (const field of ["bytes", "width", "height"]) {
    if (!isPositiveInteger(video[field]))
      errors.push(`${label}.${field} must be a positive integer.`);
  }
  if (video.mediaType !== VIDEO_MEDIA_TYPE) {
    errors.push(`${label}.mediaType must be ${VIDEO_MEDIA_TYPE}.`);
  }
  if (video.codec !== VIDEO_CODEC) errors.push(`${label}.codec must be ${VIDEO_CODEC}.`);
  if (
    typeof video.durationMs !== "number" ||
    !Number.isFinite(video.durationMs) ||
    !(video.durationMs > 0)
  ) {
    errors.push(`${label}.durationMs must be a positive finite number.`);
  }
  if (!VIDEO_SIDES.includes(video.side)) {
    errors.push(`${label}.side must be one of ${VIDEO_SIDES.join(", ")}.`);
  }
}

function validateProofVerdict(verdict, errors) {
  if (!isRecord(verdict)) {
    errors.push("proofVerdict must be an object when present.");
    return;
  }
  if (!PROOF_MODES.includes(verdict.mode)) {
    errors.push(`proofVerdict.mode must be one of ${PROOF_MODES.join(", ")}.`);
  }
  if (typeof verdict.passed !== "boolean") errors.push("proofVerdict.passed must be a boolean.");
  if (!isNonEmptyString(verdict.scenario)) {
    errors.push("proofVerdict.scenario must be a non-empty string.");
  }
  for (const field of ["failsOnBase", "passesOnHead"]) {
    if (verdict[field] !== undefined && typeof verdict[field] !== "boolean") {
      errors.push(`proofVerdict.${field} must be a boolean when present.`);
    }
  }
  for (const field of ["expectedAssertion", "detail"]) {
    if (verdict[field] !== undefined && typeof verdict[field] !== "string") {
      errors.push(`proofVerdict.${field} must be a string when present.`);
    }
  }
}

function validateImportSource(source, errors) {
  if (!isRecord(source)) {
    errors.push("importSource must be an object when present.");
    return;
  }
  if (!isNonEmptyString(source.producer)) {
    errors.push("importSource.producer must be a non-empty string.");
  }
  for (const field of ["buildCorrespondence", "nativeFingerprint"]) {
    const value = source[field];
    if (value !== undefined && !isNonEmptyString(value) && !isRecord(value)) {
      errors.push(`importSource.${field} must be a non-empty string or an object when present.`);
    }
  }
  if (
    source.receiptSha256 !== undefined &&
    (typeof source.receiptSha256 !== "string" || !SHA256_PATTERN.test(source.receiptSha256))
  ) {
    errors.push("importSource.receiptSha256 must be 64 lowercase hex characters when present.");
  }
}

function validateRevision(revision, label, errors) {
  if (
    !isRecord(revision) ||
    typeof revision.sha !== "string" ||
    !GIT_SHA_PATTERN.test(revision.sha)
  ) {
    errors.push(`${label}.sha must be a 40-character lowercase git SHA.`);
  }
}

function validateMetrics(metrics, label, outcome, errors) {
  if (!isRecord(metrics)) {
    errors.push(`${label} must be an object when present.`);
    return;
  }
  if (!Number.isInteger(metrics.changedPixels) || metrics.changedPixels < 0) {
    errors.push(`${label}.changedPixels must be a non-negative integer.`);
  }
  if (
    typeof metrics.diffRatio !== "number" ||
    !(metrics.diffRatio >= 0 && metrics.diffRatio <= 1)
  ) {
    errors.push(`${label}.diffRatio must be a number from 0 to 1.`);
  }
  if (outcome === "unchanged" && metrics.changedPixels !== 0) {
    errors.push(`${label}: an unchanged frame cannot have changed pixels.`);
  }
  if (outcome === "paired" && metrics.changedPixels === 0) {
    errors.push(`${label}: a paired frame must have changed pixels; use unchanged otherwise.`);
  }
}

function validateFrame(frame, index, seenFrameIds, errors, mode) {
  const label = `frames[${index}]`;
  if (!isRecord(frame)) {
    errors.push(`${label} must be an object.`);
    return;
  }
  if (typeof frame.frameId !== "string" || !FRAME_ID_PATTERN.test(frame.frameId)) {
    errors.push(`${label}.frameId must match ${FRAME_ID_PATTERN}.`);
  } else if (seenFrameIds.has(frame.frameId)) {
    errors.push(`${label}.frameId ${frame.frameId} is duplicated.`);
  } else {
    seenFrameIds.add(frame.frameId);
  }
  if (!isNonEmptyString(frame.title)) errors.push(`${label}.title must be a non-empty string.`);
  if (!isNonEmptyString(frame.theme)) errors.push(`${label}.theme must be a non-empty string.`);
  if (
    !isRecord(frame.viewport) ||
    !isPositiveInteger(frame.viewport.width) ||
    !isPositiveInteger(frame.viewport.height)
  ) {
    errors.push(`${label}.viewport must have positive integer width and height.`);
  }
  if (frame.video !== undefined && frame.video !== null) {
    validateVideo(frame.video, `${label}.video`, errors);
  }
  if (!FRAME_OUTCOMES.includes(frame.outcome)) {
    errors.push(`${label}.outcome must be one of ${FRAME_OUTCOMES.join(", ")}.`);
    return;
  }
  const present = (kind) => frame[kind] !== undefined && frame[kind] !== null;
  if (mode === "single-revision") {
    // One revision has nothing to compare against, so each frame is a lone capture.
    if (frame.outcome !== "head-only") {
      errors.push(`${label}.outcome must be head-only in a single-revision manifest.`);
    }
    for (const kind of ["before", "diff"]) {
      if (present(kind)) {
        errors.push(`${label}.${kind} is not allowed in a single-revision manifest.`);
      }
    }
  }
  if (!present("after")) errors.push(`${label}.after is required.`);
  if (frame.outcome !== "head-only" && !present("before")) {
    errors.push(`${label}.before is required for a ${frame.outcome} frame.`);
  }
  if (frame.outcome !== "unchanged" && !present("sheet")) {
    errors.push(`${label}.sheet is required for a ${frame.outcome} frame.`);
  }
  for (const kind of ASSET_KINDS) {
    if (present(kind)) validateAsset(frame[kind], `${label}.${kind}`, errors);
  }
  if (frame.metrics !== undefined && frame.metrics !== null) {
    validateMetrics(frame.metrics, `${label}.metrics`, frame.outcome, errors);
  }
}

export function validateManifest(manifest) {
  const errors = [];
  if (!isRecord(manifest)) return { ok: false, errors: ["The manifest must be a JSON object."] };

  if (manifest.schema !== SCHEMA_VERSION) errors.push(`schema must be ${SCHEMA_VERSION}.`);
  if (!isNonEmptyString(manifest.bundleId) || !BUNDLE_ID_PATTERN.test(manifest.bundleId)) {
    errors.push(
      "bundleId must be a non-empty identifier of letters, digits, dot, dash or underscore.",
    );
  }
  if (!MANIFEST_MODES.includes(manifest.mode)) {
    errors.push(`mode must be one of ${MANIFEST_MODES.join(", ")}.`);
  }
  if (!MANIFEST_TIERS.includes(manifest.tier)) {
    errors.push(`tier must be one of ${MANIFEST_TIERS.join(", ")}.`);
  }
  if (manifest.generatedAt !== undefined && Number.isNaN(Date.parse(manifest.generatedAt))) {
    errors.push("generatedAt must be an ISO date-time string when present.");
  }

  const revisions = manifest.revisions;
  if (!isRecord(revisions)) {
    errors.push("revisions must be an object with before and after.");
  } else {
    // A single-revision capture has no base, so revisions.before may be omitted or null.
    const baseOptional =
      manifest.mode === "single-revision" &&
      (revisions.before === undefined || revisions.before === null);
    if (!baseOptional) validateRevision(revisions.before, "revisions.before", errors);
    validateRevision(revisions.after, "revisions.after", errors);
    if (
      manifest.mode === "source-diff" &&
      isRecord(revisions.before) &&
      isRecord(revisions.after) &&
      revisions.before.sha === revisions.after.sha
    ) {
      errors.push("A source-diff manifest needs different before and after revisions.");
    }
    if (revisions.camera !== undefined && revisions.camera !== null) {
      const camera = revisions.camera;
      const shaOk =
        camera?.sha === null ||
        (typeof camera?.sha === "string" && GIT_SHA_PATTERN.test(camera.sha));
      if (!isRecord(camera) || !shaOk) {
        errors.push("revisions.camera.sha must be a 40-character git SHA or null.");
      }
    }
  }

  const environment = manifest.environment;
  if (!isRecord(environment)) {
    errors.push("environment must be an object.");
  } else {
    for (const field of ["os", "arch", "chromiumVersion"]) {
      if (!isNonEmptyString(environment[field])) {
        errors.push(`environment.${field} must be a non-empty string.`);
      }
    }
    if (typeof environment.dpr !== "number" || !(environment.dpr > 0)) {
      errors.push("environment.dpr must be a positive number.");
    }
  }

  if (
    !Array.isArray(manifest.coverageLimits) ||
    manifest.coverageLimits.length === 0 ||
    !manifest.coverageLimits.every(isNonEmptyString)
  ) {
    errors.push("coverageLimits must be a non-empty list of statements.");
  }

  if (!Array.isArray(manifest.frames) || manifest.frames.length === 0) {
    errors.push("frames must be a non-empty list.");
  } else {
    const seenFrameIds = new Set();
    manifest.frames.forEach((frame, index) =>
      validateFrame(frame, index, seenFrameIds, errors, manifest.mode),
    );
  }

  if (manifest.proofVerdict !== undefined && manifest.proofVerdict !== null) {
    validateProofVerdict(manifest.proofVerdict, errors);
  }
  if (manifest.importSource !== undefined && manifest.importSource !== null) {
    validateImportSource(manifest.importSource, errors);
  }

  return { ok: errors.length === 0, errors };
}

function summarizeFrames(frames) {
  const count = (outcome) => frames.filter((frame) => frame.outcome === outcome).length;
  return {
    frameCount: frames.length,
    paired: count("paired"),
    anchored: count("anchored"),
    headOnly: count("head-only"),
    unchanged: count("unchanged"),
  };
}

function bundleIdentity({ mode, tier, revisions, environment, frames }) {
  return {
    mode,
    tier,
    before: revisions?.before?.sha ?? null,
    after: revisions?.after?.sha ?? null,
    camera: revisions?.camera ?? null,
    environment,
    frames: frames
      .map((frame) => ({
        frameId: frame.frameId,
        outcome: frame.outcome,
        sha256: Object.fromEntries(
          ASSET_KINDS.filter((kind) => frame[kind] !== undefined && frame[kind] !== null).map(
            (kind) => [kind, frame[kind].sha256],
          ),
        ),
        // Undefined when the frame has no clip, so a bundle id without video is unchanged.
        videoSha256: frame.video?.sha256 ?? undefined,
      }))
      .toSorted((left, right) => String(left.frameId).localeCompare(String(right.frameId))),
  };
}

/**
 * The bundle id covers the revisions, camera, environment and every asset
 * hash (including each frame's optional video), but not generatedAt, so the
 * same evidence always gets the same id.
 */
export function buildManifest({
  mode,
  tier,
  revisions,
  environment,
  coverageLimits,
  frames,
  proofVerdict,
  importSource,
  generatedAt = new Date().toISOString(),
}) {
  const frameList = structuredClone(frames ?? []);
  const manifest = {
    schema: SCHEMA_VERSION,
    bundleId: computeBundleId(
      bundleIdentity({ mode, tier, revisions, environment, frames: frameList }),
    ),
    generatedAt,
    mode,
    tier,
    revisions: structuredClone(revisions),
    environment: structuredClone(environment),
    coverageLimits: [...(coverageLimits ?? [])],
    frames: frameList,
    summary: summarizeFrames(frameList),
  };
  if (proofVerdict !== undefined && proofVerdict !== null) {
    manifest.proofVerdict = structuredClone(proofVerdict);
  }
  if (importSource !== undefined && importSource !== null) {
    manifest.importSource = structuredClone(importSource);
  }
  const result = validateManifest(manifest);
  if (!result.ok) throw new ManifestValidationError(result.errors);
  return manifest;
}

export function serializeManifest(manifest) {
  return `${prettyCanonicalJson(manifest)}\n`;
}

function shortSha(sha) {
  return String(sha).slice(0, 7);
}

function escapeMarkdown(text) {
  return String(text)
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|&]/g, "\\$&");
}

function escapeHtmlAttribute(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function codeSpan(text) {
  return `\`${String(text).replace(/\s+/g, " ").replaceAll("`", "'")}\``;
}

function formatViewport(viewport) {
  return `${viewport.width}×${viewport.height}`;
}

export function formatDeltaPercent(metrics) {
  if (!isRecord(metrics)) return null;
  const ratio = Number(metrics.diffRatio);
  if (!Number.isFinite(ratio)) return null;
  if (metrics.changedPixels > 0 && ratio < 0.0001) return "Δ <0.01%";
  return `Δ ${(ratio * 100).toFixed(2)}%`;
}

function makeUrlLookup(hostedUrlsByRelativePath) {
  if (hostedUrlsByRelativePath instanceof Map) return (key) => hostedUrlsByRelativePath.get(key);
  if (isRecord(hostedUrlsByRelativePath)) return (key) => hostedUrlsByRelativePath[key];
  return () => undefined;
}

function assertHostedUrl(url, label) {
  if (typeof url !== "string" || !HOSTED_URL_PATTERN.test(url)) {
    throw new TypeError(`${label} must be an https URL without spaces or quotes.`);
  }
  return url;
}

/**
 * A capture with no base revision (the explicit single-revision mode, or any
 * manifest that records no before revision) is shown as "Captured at <sha>"
 * with no base-to-head arrow and no pixel delta, since there is nothing to
 * compare against.
 */
function isSingleRevisionManifest(manifest) {
  return manifest?.mode === "single-revision" || manifest?.revisions?.before == null;
}

function assertRenderable(manifest) {
  const afterSha = manifest?.revisions?.after?.sha;
  if (typeof afterSha !== "string" || !GIT_SHA_PATTERN.test(afterSha)) {
    throw new TypeError("The manifest needs a 40-character revisions.after.sha to render.");
  }
  if (!isSingleRevisionManifest(manifest)) {
    const beforeSha = manifest?.revisions?.before?.sha;
    if (typeof beforeSha !== "string" || !GIT_SHA_PATTERN.test(beforeSha)) {
      throw new TypeError("The manifest needs a 40-character revisions.before.sha to render.");
    }
  }
  if (typeof manifest.bundleId !== "string" || !BUNDLE_ID_PATTERN.test(manifest.bundleId)) {
    throw new TypeError("The manifest needs a safe bundleId to render.");
  }
  if (!Array.isArray(manifest.frames))
    throw new TypeError("The manifest needs a frames list to render.");
}

function markerAttributes(manifest) {
  return `head=${manifest.revisions.after.sha} bundle=${manifest.bundleId} digest=${computeManifestDigest(manifest)}`;
}

function frameHeading(frame, singleRevision = false) {
  const parts = [
    escapeMarkdown(frame.title),
    escapeMarkdown(frame.theme),
    formatViewport(frame.viewport),
  ];
  if (!singleRevision) {
    parts.push(`\`${frame.outcome}\``);
    const delta = formatDeltaPercent(frame.metrics);
    if (delta !== null) parts.push(delta);
  }
  return `### ${parts.join(" · ")}`;
}

function outcomeNote(frame, beforeSha, singleRevision = false) {
  if (singleRevision) {
    return frame.anchorLabel ? `_${escapeMarkdown(frame.anchorLabel)}_` : null;
  }
  if (frame.outcome === "anchored") {
    const reason = frame.anchorLabel ? `: ${escapeMarkdown(frame.anchorLabel)}` : "";
    return `_Not present on base ${beforeSha}; the before capture is the anchored view${reason}._`;
  }
  if (frame.outcome === "head-only") {
    const reason = frame.anchorLabel ? `: ${escapeMarkdown(frame.anchorLabel)}` : "";
    return `_New on head; there is no base capture to compare${reason}._`;
  }
  return null;
}

function rawCaptureTable(manifest, frame, lookup, beforeSha, afterSha, singleRevision = false) {
  const columns = [];
  if (frame.before && !singleRevision)
    columns.push({ kind: "before", label: `Before (${beforeSha})`, asset: frame.before });
  columns.push({
    kind: "after",
    label: singleRevision ? `Captured (${afterSha})` : `After (${afterSha})`,
    asset: frame.after,
  });
  if (frame.diff && !singleRevision)
    columns.push({ kind: "diff", label: "Diff", asset: frame.diff });
  const cells = columns.map((column) => {
    const url = assertHostedUrl(
      lookup(column.asset.relativePath),
      `Hosted URL for ${column.asset.relativePath}`,
    );
    return `![${formatAttachAltKey(manifest.bundleId, frame.frameId, column.kind)}](${url})`;
  });
  return [
    `| ${columns.map((column) => column.label).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    `| ${cells.join(" | ")} |`,
  ].join("\n");
}

function formatVideoDuration(durationMs) {
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function describeVideo(video) {
  return `${video.side} · ${formatVideoDuration(video.durationMs)} · ${formatViewport(video)} · MP4`;
}

function hostedVideoUrl(frame, lookup) {
  if (!isRecord(frame.video)) return null;
  const url = lookup(frame.video.relativePath);
  return typeof url === "string" && HOSTED_URL_PATTERN.test(url) ? url : null;
}

/**
 * A bare hosted URL on its own line is what GitHub turns into an inline
 * <video controls>; the labelled link is the fallback where it does not.
 */
function prVideoLines(frame, lookup, indent = "") {
  const url = hostedVideoUrl(frame, lookup);
  if (url === null) return null;
  return [
    `${indent}**Video** · ${describeVideo(frame.video)}`,
    "",
    `${indent}${url}`,
    "",
    `${indent}[Open the MP4 clip](${url})`,
  ];
}

function proofSummary(verdict) {
  const label = verdict.mode === "bug-proof" ? "Bug proof" : "Diff proof";
  const facts = [];
  if (verdict.failsOnBase !== undefined) {
    facts.push(verdict.failsOnBase ? "failed on base" : "did not fail on base");
  }
  if (verdict.passesOnHead !== undefined) {
    facts.push(verdict.passesOnHead ? "passed on head" : "did not pass on head");
  }
  const outcome = verdict.passed ? "verified" : "not verified";
  return `${label} ${outcome}${facts.length > 0 ? `: ${facts.join(", ")}` : ""}`;
}

function proofVerdictLine(verdict) {
  if (!isRecord(verdict)) return null;
  return `**${proofSummary(verdict)}** · scenario ${codeSpan(verdict.scenario)}`;
}

function proofVerdictSection(verdict) {
  if (!isRecord(verdict)) return [];
  const lines = ["### Proof verdict", "", `- ${proofVerdictLine(verdict)}`];
  if (typeof verdict.expectedAssertion === "string" && verdict.expectedAssertion !== "") {
    lines.push(`- Expected assertion: ${escapeMarkdown(verdict.expectedAssertion)}`);
  }
  if (typeof verdict.detail === "string" && verdict.detail !== "") {
    lines.push(`- Detail: ${escapeMarkdown(verdict.detail)}`);
  }
  return [...lines, ""];
}

function importSourceText(source) {
  const compact = (value) =>
    typeof value === "string" ? codeSpan(value.slice(0, 80)) : "recorded";
  return [
    `producer ${codeSpan(source.producer)}`,
    typeof source.receiptSha256 === "string"
      ? `receipt ${codeSpan(source.receiptSha256.slice(0, 16))}`
      : null,
    source.buildCorrespondence === undefined
      ? null
      : `build ${compact(source.buildCorrespondence)}`,
    source.nativeFingerprint === undefined ? null : `native ${compact(source.nativeFingerprint)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function unchangedSection(manifest, unchangedFrames, lookup) {
  const lines = [
    "<details><summary>Unchanged frames (0 changed pixels)</summary>",
    "",
    "Measured no visible change between base and head for these frames.",
    "",
  ];
  for (const frame of unchangedFrames) {
    const label = `${escapeMarkdown(frame.title)} · ${escapeMarkdown(frame.theme)} · ${formatViewport(frame.viewport)}`;
    const url = lookup(frame.after?.relativePath);
    lines.push(`- ${label}`);
    const blocks = [];
    if (typeof url === "string" && HOSTED_URL_PATTERN.test(url)) {
      const alt = escapeHtmlAttribute(
        formatAttachAltKey(manifest.bundleId, frame.frameId, "after"),
      );
      blocks.push(`  <img width="320" alt="${alt}" src="${url}">`);
    }
    const videoLines = prVideoLines(frame, lookup, "  ");
    if (videoLines !== null) blocks.push(videoLines.join("\n"));
    for (const block of blocks) lines.push("", block);
    if (blocks.length > 0) lines.push("");
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

function coverageNote(coverageLimits) {
  const [first, ...rest] = Array.isArray(coverageLimits) ? coverageLimits : [];
  if (first === undefined) return null;
  const text =
    first.length > MAX_COVERAGE_NOTE_CHARACTERS
      ? `${first.slice(0, MAX_COVERAGE_NOTE_CHARACTERS - 1)}…`
      : first;
  const more = rest.length > 0 ? ` (+${rest.length} more in the evidence record)` : "";
  return `> Coverage: ${escapeMarkdown(text)}${more}`;
}

/**
 * The bounded Visuals block spliced into a PR description. Every PNG it hosts
 * is an image, so a renderer-side check can match each one to an <img>; a
 * frame's optional MP4 is the one exception, a bare hosted URL line that
 * GitHub renders as a <video>.
 */
export function renderPrVisualsMarkdown({
  manifest,
  hostedUrlsByRelativePath,
  commentUrl,
  historical = false,
}) {
  assertRenderable(manifest);
  const lookup = makeUrlLookup(hostedUrlsByRelativePath);
  const singleRevision = isSingleRevisionManifest(manifest);
  const beforeSha = singleRevision ? null : shortSha(manifest.revisions.before.sha);
  const afterSha = shortSha(manifest.revisions.after.sha);
  const evidenceLabel =
    typeof commentUrl === "string" && commentUrl.length > 0
      ? `[Full evidence & manifest](${assertHostedUrl(commentUrl, "commentUrl")})`
      : "Full evidence & manifest";
  const historicalTag = historical ? " (historical replay)" : "";
  const captured = singleRevision
    ? `**Captured at \`${afterSha}\`${historicalTag}**`
    : `**Captured${historicalTag}** · \`${beforeSha} → ${afterSha}\``;

  const lines = [
    `${VISUALS_MARKER_START_PREFIX} ${markerAttributes(manifest)} -->`,
    `${captured} · \`${manifest.tier}\` · ${evidenceLabel}`,
  ];
  const proof = proofVerdictLine(manifest.proofVerdict);
  if (proof !== null) lines.push("", proof);
  const note = coverageNote(manifest.coverageLimits);
  if (note !== null) lines.push("", note);

  const changedFrames = manifest.frames.filter((frame) => frame.outcome !== "unchanged");
  const unchangedFrames = manifest.frames.filter((frame) => frame.outcome === "unchanged");

  for (const frame of changedFrames) {
    const sheetUrl = assertHostedUrl(
      lookup(frame.sheet?.relativePath),
      `Hosted URL for the ${frame.frameId} sheet`,
    );
    lines.push("", frameHeading(frame, singleRevision));
    const frameNote = outcomeNote(frame, beforeSha, singleRevision);
    if (frameNote !== null) lines.push("", frameNote);
    lines.push(
      "",
      `![${formatAttachAltKey(manifest.bundleId, frame.frameId, "sheet")}](${sheetUrl})`,
    );
    const videoLines = prVideoLines(frame, lookup);
    if (videoLines !== null) lines.push("", ...videoLines);
    lines.push(
      "",
      `<details><summary>${singleRevision ? "Raw capture" : "Raw Before / After / Diff captures"}</summary>`,
      "",
      rawCaptureTable(manifest, frame, lookup, beforeSha, afterSha, singleRevision),
      "",
      "</details>",
    );
  }

  if (unchangedFrames.length > 0)
    lines.push("", unchangedSection(manifest, unchangedFrames, lookup));
  if (changedFrames.length === 0) {
    lines.push(
      "",
      `No visible change measured across ${unchangedFrames.length} captured frame(s).`,
    );
  }
  lines.push(VISUALS_MARKER_END);
  return `${lines.join("\n")}\n`;
}

function hostedLink(label, asset, lookup) {
  if (!asset) return null;
  const url = lookup(asset.relativePath);
  return typeof url === "string" && HOSTED_URL_PATTERN.test(url)
    ? `[${label}](${url})`
    : `${label} (not hosted)`;
}

/**
 * The keyed comment lets a later run recover which hosted URL belongs to which
 * frame's video, since an uploaded video carries no alt text to key it by.
 */
function evidenceVideoLine(manifest, frame, lookup) {
  if (!isRecord(frame.video)) return null;
  const description = describeVideo(frame.video);
  const url = hostedVideoUrl(frame, lookup);
  if (url === null) return `- Video: ${description} (not hosted)`;
  const key = formatVideoAltKey(manifest.bundleId, frame.frameId);
  return `- Video: [${description}](${url}) ${VIDEO_KEY_MARKER_PREFIX} asset=${key} url=${url} -->`;
}

function backtickFence(text) {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longestRun + 1));
}

function evidenceFrameSection(manifest, frame, lookup, singleRevision = false) {
  const lines = [frameHeading(frame, singleRevision).replace(/^### /, "#### ")];
  const beforeSha = singleRevision ? null : shortSha(manifest.revisions.before.sha);
  const frameNote = outcomeNote(frame, beforeSha, singleRevision);
  if (frameNote !== null) lines.push("", frameNote);
  const sheetUrl = frame.sheet ? lookup(frame.sheet.relativePath) : undefined;
  if (typeof sheetUrl === "string" && HOSTED_URL_PATTERN.test(sheetUrl)) {
    lines.push(
      "",
      `![${formatAttachAltKey(manifest.bundleId, frame.frameId, "sheet")}](${sheetUrl})`,
    );
  }
  const metrics = frame.metrics;
  const details = [];
  if (isRecord(metrics)) {
    details.push(
      `changed pixels \`${metrics.changedPixels}\` of \`${metrics.totalPixels ?? "unknown"}\``,
    );
    if (metrics.dimensionsChanged) details.push("dimensions changed");
    if (isRecord(metrics.bounds)) {
      details.push(
        `bounds \`${metrics.bounds.minX},${metrics.bounds.minY} to ${metrics.bounds.maxX},${metrics.bounds.maxY}\``,
      );
    }
  }
  const links = ["sheet", "before", "after", "diff"]
    .map((kind) => hostedLink(kind, frame[kind], lookup))
    .filter((link) => link !== null);
  lines.push("", `- Frame id: \`${frame.frameId}\``);
  if (details.length > 0) lines.push(`- Metrics: ${details.join(", ")}`);
  if (links.length > 0) lines.push(`- Assets: ${links.join(" · ")}`);
  const videoLine = evidenceVideoLine(manifest, frame, lookup);
  if (videoLine !== null) lines.push(videoLine);
  const hashes = ASSET_KINDS.filter((kind) => frame[kind]).map(
    (kind) => `${kind} \`${frame[kind].sha256.slice(0, 16)}\``,
  );
  if (isRecord(frame.video)) hashes.push(`video \`${frame.video.sha256.slice(0, 16)}\``);
  if (hashes.length > 0) lines.push(`- SHA-256 prefixes: ${hashes.join(", ")}`);
  return lines.join("\n");
}

/**
 * The full evidence record kept as a comment. A newer record may mark it
 * superseded, but the record and the images it hosts are never removed.
 */
export function renderEvidenceCommentMarkdown({
  manifest,
  hostedUrlsByRelativePath,
  supersededByUrl = null,
}) {
  assertRenderable(manifest);
  const lookup = makeUrlLookup(hostedUrlsByRelativePath);
  const digest = computeManifestDigest(manifest);
  const singleRevision = isSingleRevisionManifest(manifest);
  const camera = manifest.revisions.camera;
  const cameraText = camera
    ? [
        camera.sha ? `\`${camera.sha}\`` : "`unknown`",
        camera.source ? `source \`${camera.source}\`` : null,
        camera.overlayFilesSha256 ? `overlay \`${camera.overlayFilesSha256.slice(0, 16)}\`` : null,
        camera.dirty ? "uncommitted changes" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "`not recorded`";
  const environment = manifest.environment ?? {};
  const revisionRows = singleRevision
    ? [`| Captured at | \`${manifest.revisions.after.sha}\` |`]
    : [
        `| Before (base) | \`${manifest.revisions.before.sha}\` |`,
        `| After (head) | \`${manifest.revisions.after.sha}\` |`,
      ];
  const importRows =
    isRecord(manifest.importSource) && typeof manifest.importSource.producer === "string"
      ? [`| Import source | ${importSourceText(manifest.importSource)} |`]
      : [];

  const lines = [`${EVIDENCE_COMMENT_MARKER_PREFIX} ${markerAttributes(manifest)} -->`];
  if (supersededByUrl !== null && supersededByUrl !== undefined) {
    lines.push(`> **Superseded** by ${assertHostedUrl(supersededByUrl, "supersededByUrl")}`, "");
  }
  lines.push(
    "## Visual evidence record",
    "",
    "| Field | Value |",
    "| --- | --- |",
    ...revisionRows,
    `| Camera | ${cameraText} |`,
    `| Mode and tier | \`${manifest.mode}\` · \`${manifest.tier}\` |`,
    `| Environment | \`${environment.os}\` \`${environment.arch}\` · Chromium \`${environment.chromiumVersion}\` · DPR \`${environment.dpr}\` |`,
    ...importRows,
    `| Generated | \`${manifest.generatedAt ?? "unknown"}\` |`,
    `| Bundle | \`${manifest.bundleId}\` |`,
    `| Manifest digest | \`${digest}\` |`,
    "",
    "### Coverage limits",
    "",
    ...(manifest.coverageLimits ?? []).map((limit) => `- ${escapeMarkdown(limit)}`),
    "",
  );
  lines.push(...proofVerdictSection(manifest.proofVerdict));
  lines.push("### Frames");
  for (const frame of manifest.frames)
    lines.push("", evidenceFrameSection(manifest, frame, lookup, singleRevision));

  const withoutManifest = `${lines.join("\n")}\n`;
  const manifestJson = prettyCanonicalJson(manifest);
  const fence = backtickFence(manifestJson);
  const manifestBlock = [
    "",
    "<details><summary>manifest.json</summary>",
    "",
    `${fence}json`,
    manifestJson,
    fence,
    "",
    "</details>",
    "",
  ].join("\n");
  if (withoutManifest.length + manifestBlock.length <= MAX_COMMENT_CHARACTERS) {
    return withoutManifest + manifestBlock;
  }
  return `${withoutManifest}\n_The manifest is omitted here because it exceeds the comment size limit; the digest above identifies it._\n`;
}
