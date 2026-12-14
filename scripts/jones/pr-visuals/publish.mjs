import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  EVIDENCE_COMMENT_MARKER_PREFIX,
  VIDEO_CARRIER_MARKER_PREFIX,
  VISUALS_MARKER_END,
  computeFileSha256,
  computeManifestDigest,
  formatAttachAltKey,
  formatVideoAltKey,
  renderEvidenceCommentMarkdown,
  renderPrVisualsMarkdown,
  validateManifest,
} from "./manifest.mjs";
import {
  extractImgTagsFromHtml,
  findHostedUrls,
  findLocalPathLeaks,
  findMarkerStartIndexes,
  parseMarkerAttributes,
  parseVideoReferences,
  parseVisualsMarker,
  verifyPublishedVisuals,
} from "./verify.mjs";

const JOURNAL_SCHEMA = "jones-pr-visual-publish-journal/v1";
const RECEIPT_SCHEMA = "jones-pr-visual-publish-receipt/v1";
const ASSET_KINDS = ["sheet", "before", "after", "diff"];
const HOSTED_ASSET_URL = /^https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9-]+$/;
const MARKDOWN_ALT_IMAGE =
  /!\[(pv:[^\]\s]+)\]\((https:\/\/github\.com\/user-attachments\/assets\/[^)\s]+)\)/g;
const SUPERSEDED_LINE = /^> \*\*Superseded\*\* by .*(?:\r?\n){1,2}/m;
const DRY_RUN_ASSET_URL =
  "https://github.com/user-attachments/assets/00000000-0000-4000-8000-000000000000";
// GitHub rejects video uploads over 10 MiB; staying under 10 MB leaves a safety margin.
const DEFAULT_MAX_VIDEO_BYTES = 10_000_000;

export class PublishError extends Error {
  constructor(code, message, details = {}, options) {
    super(message, options);
    this.name = "PublishError";
    this.code = code;
    this.details = details;
  }
}

export function isInstallationToken(token) {
  return typeof token === "string" && token.trim().startsWith("ghs_");
}

function classifyLines(text) {
  const rows = [];
  let inComment = false;
  for (const line of text.split("\n")) {
    let touchesComment = inComment;
    let visible = false;
    let cursor = 0;
    while (cursor < line.length) {
      if (inComment) {
        const close = line.indexOf("-->", cursor);
        if (close === -1) {
          cursor = line.length;
        } else {
          inComment = false;
          cursor = close + 3;
        }
      } else {
        const open = line.indexOf("<!--", cursor);
        if (line.slice(cursor, open === -1 ? line.length : open).trim() !== "") visible = true;
        if (open === -1) {
          cursor = line.length;
        } else {
          inComment = true;
          touchesComment = true;
          cursor = open + 4;
        }
      }
    }
    rows.push({ line, touchesComment, visible });
  }
  return rows;
}

const METADATA_PATTERNS = [
  /\b(?:Lift-PR|Form-PR):/,
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d+/i,
  /codesmith:footer/,
  /https:\/\/github\.com\/user-attachments\//,
];

const matchesMetadata = (line) => METADATA_PATTERNS.some((pattern) => pattern.test(line));
const isProtectedRow = (row) => row.touchesComment || matchesMetadata(row.line);

function findMarkerSpan(body) {
  const starts = findMarkerStartIndexes(body);
  if (starts.length === 0) return null;
  if (starts.length > 1) {
    throw new PublishError(
      "duplicate_marker_blocks",
      "The PR body holds more than one jones-visual-evidence block; remove the extras by hand.",
    );
  }
  const openClose = body.indexOf("-->", starts[0]);
  const endIndex = openClose === -1 ? -1 : body.indexOf(VISUALS_MARKER_END, openClose + 3);
  if (endIndex === -1) {
    throw new PublishError(
      "unclosed_marker_block",
      "The PR body has a jones-visual-evidence begin marker with no end marker.",
    );
  }
  return { start: starts[0], end: endIndex + VISUALS_MARKER_END.length };
}

function outsideMarkerBlock(body) {
  const span = findMarkerSpan(body);
  return span === null ? body : `${body.slice(0, span.start)}\n${body.slice(span.end)}`;
}

export function extractProtectedBodyLines(body) {
  if (typeof body !== "string" || body === "") return [];
  return classifyLines(outsideMarkerBlock(body))
    .filter(isProtectedRow)
    .map((row) => row.line);
}

function countLines(lines) {
  const counts = new Map();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

function findVisualsSection(body) {
  const heading = /^##[ \t]+Visuals[ \t]*\r?$/m.exec(body);
  if (heading === null) return null;
  let bodyStart = heading.index + heading[0].length;
  if (body[bodyStart] === "\n") bodyStart += 1;
  const rest = body.slice(bodyStart);
  const terminator = /^(?:#{1,2}[ \t]|---[ \t]*\r?$|.*codesmith:footer)/m.exec(rest);
  return { bodyStart, bodyEnd: terminator === null ? body.length : bodyStart + terminator.index };
}

function findFooterInsertionPoint(body) {
  const footer = /^.*codesmith:footer/m.exec(body);
  if (footer === null) return body.length;
  const before = body.slice(0, footer.index);
  const rule = /(?:^|\n)(---[ \t]*\r?\n(?:[ \t]*\r?\n)*)$/.exec(before);
  return rule === null ? footer.index : before.length - rule[1].length;
}

function trailingBreaks(text) {
  const match = /(?:\r?\n)*$/.exec(text);
  return match[0].split("\n").length - 1;
}

function joinSection(head, section, tail, eol) {
  const lead = head === "" ? "" : eol.repeat(Math.max(0, 2 - trailingBreaks(head)));
  const trail = tail === "" ? eol : `${eol}${eol}`;
  return `${head}${lead}${section}${trail}${tail}`;
}

export function spliceVisualsSection(rawBody, renderedBlock) {
  const body = typeof rawBody === "string" ? rawBody : "";
  if (typeof renderedBlock !== "string" || renderedBlock.trim() === "") {
    throw new PublishError("invalid_block", "The rendered visuals block is empty.");
  }
  if (
    findMarkerStartIndexes(renderedBlock).length !== 1 ||
    !renderedBlock.includes(VISUALS_MARKER_END)
  ) {
    throw new PublishError(
      "invalid_block",
      "The rendered visuals block must hold exactly one begin marker and an end marker.",
    );
  }
  const leaks = findLocalPathLeaks(renderedBlock);
  if (leaks.length > 0) {
    throw new PublishError(
      "local_path_leak",
      `The rendered visuals block exposes local paths: ${leaks.join(", ")}`,
      { leaks },
    );
  }

  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const block = renderedBlock.replace(/\s+$/, "").replace(/\r?\n/g, eol);
  const expected = countLines(extractProtectedBodyLines(body));

  const span = findMarkerSpan(body);
  let next;
  if (span !== null) {
    next = `${body.slice(0, span.start)}${block}${body.slice(span.end)}`;
  } else {
    const section = findVisualsSection(body);
    if (section !== null) {
      const placeholder = body.slice(section.bodyStart, section.bodyEnd);
      for (const row of classifyLines(placeholder)) {
        const droppable = row.touchesComment && !row.visible && !matchesMetadata(row.line);
        if (droppable && expected.has(row.line)) expected.set(row.line, expected.get(row.line) - 1);
      }
      const heading = body.slice(0, section.bodyStart);
      const trimmedHeading = heading.endsWith("\n") ? heading : `${heading}${eol}`;
      next = joinSection(trimmedHeading, block, body.slice(section.bodyEnd), eol);
    } else {
      const point = findFooterInsertionPoint(body);
      const heading = `## Visuals${eol}${eol}${block}`;
      next = joinSection(body.slice(0, point), heading, body.slice(point), eol);
    }
  }

  const produced = countLines(next.split("\n"));
  for (const [line, count] of expected) {
    if ((produced.get(line) ?? 0) < count) {
      throw new PublishError(
        "protected_line_lost",
        `Updating the PR body would drop a protected line: ${line.trim().slice(0, 120)}`,
        { line },
      );
    }
  }
  return next;
}

export function parseHostedAttachmentsFromBody(body) {
  const found = new Map();
  if (typeof body !== "string") return found;
  for (const match of body.matchAll(MARKDOWN_ALT_IMAGE)) found.set(match[1], match[2]);
  for (const tag of extractImgTagsFromHtml(body)) {
    const src = tag.src ?? "";
    if (tag.alt?.startsWith("pv:") && HOSTED_ASSET_URL.test(src)) found.set(tag.alt, src);
  }
  return found;
}

function execGh(execFileImpl, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFileImpl(
      "gh",
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new PublishError(
              "gh_failed",
              `gh ${args.slice(0, 3).join(" ")} failed: ${String(stderr || error.message)
                .trim()
                .slice(0, 500)}`,
              { exitCode: error.code ?? null },
              { cause: error },
            ),
          );
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    child.stdin?.end(input);
  });
}

export function createDefaultGhClient({ execFile = NodeChildProcess.execFile } = {}) {
  const run = (args, input) => execGh(execFile, args, input);
  const api = async (args, input) => JSON.parse((await run(["api", ...args], input)).stdout);

  return {
    async checkAttachSupport() {
      const { stdout, stderr } = await run(["pr", "comment", "--help"]);
      return { supported: `${stdout}\n${stderr}`.includes("--attach") };
    },
    async checkUserToken() {
      let token = "";
      try {
        token = (await run(["auth", "token"])).stdout.trim();
      } catch {
        return { ok: false, kind: "missing" };
      }
      if (token === "") return { ok: false, kind: "missing" };
      return isInstallationToken(token)
        ? { ok: false, kind: "installation" }
        : { ok: true, kind: "user" };
    },
    async getPullRequest(repo, prNumber) {
      const pr = await api([`repos/${repo}/pulls/${prNumber}`]);
      return {
        number: pr.number,
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        body: pr.body ?? "",
        url: pr.html_url,
      };
    },
    async getPullRequestRendered(repo, prNumber) {
      const pr = await api([
        "-H",
        "Accept: application/vnd.github.html+json",
        `repos/${repo}/pulls/${prNumber}`,
      ]);
      return {
        number: pr.number,
        headSha: pr.head.sha,
        body: pr.body ?? "",
        bodyHtml: pr.body_html ?? "",
      };
    },
    async listIssueComments(repo, prNumber) {
      const pages = await api([
        "--paginate",
        "--slurp",
        `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
      ]);
      return pages.flat().map((comment) => ({
        id: comment.id,
        url: comment.html_url,
        body: comment.body ?? "",
      }));
    },
    async postCommentWithAttachments(repo, prNumber, body, attachments) {
      const args = ["pr", "comment", String(prNumber), "--repo", repo, "--body-file", "-"];
      for (const attachment of attachments) {
        const filePath = attachment.absolutePath ?? attachment.filePath;
        if (typeof filePath !== "string" || filePath === "") {
          throw new PublishError("unattachable_path", "An attachment needs a file path.");
        }
        if (filePath.includes("#")) {
          throw new PublishError(
            "unattachable_path",
            "gh --attach splits on '#'; rename the bundle path.",
          );
        }
        // A video carries no alt text, so a null altKey attaches the bare path.
        const hasAltKey = typeof attachment.altKey === "string" && attachment.altKey !== "";
        args.push("--attach", hasAltKey ? `${filePath}#${attachment.altKey}` : filePath);
      }
      const { stdout } = await run(args, body);
      return { url: stdout.trim() };
    },
    async updateIssueComment(repo, commentId, body) {
      const comment = await api(
        ["-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "--input", "-"],
        JSON.stringify({ body }),
      );
      return { id: comment.id, url: comment.html_url, body: comment.body ?? "" };
    },
    async updatePullRequestBody(repo, prNumber, body) {
      await run(["pr", "edit", String(prNumber), "--repo", repo, "--body-file", "-"], body);
    },
  };
}

function toHostedUrlRecord(urlsByRelativePath) {
  return Object.fromEntries(urlsByRelativePath);
}

function collectAssets(manifest) {
  const byPath = new Map();
  for (const frame of manifest.frames) {
    for (const kind of ASSET_KINDS) {
      const ref = frame[kind];
      if (!ref || byPath.has(ref.relativePath)) continue;
      byPath.set(ref.relativePath, {
        altKey: formatAttachAltKey(manifest.bundleId, frame.frameId, kind),
        kind,
        frameId: frame.frameId,
        relativePath: ref.relativePath,
        sha256: ref.sha256,
      });
    }
  }
  return Array.from(byPath.values());
}

function collectVideoAssets(manifest) {
  const byPath = new Map();
  for (const frame of manifest.frames) {
    const video = frame.video;
    if (!video || byPath.has(video.relativePath)) continue;
    byPath.set(video.relativePath, {
      altKey: formatVideoAltKey(manifest.bundleId, frame.frameId),
      kind: "video",
      frameId: frame.frameId,
      relativePath: video.relativePath,
      sha256: video.sha256,
    });
  }
  return Array.from(byPath.values());
}

const isInsideRoot = (root, candidate) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
};

async function verifyBundleAssets(bundleDir, assets, maxAssetBytes) {
  const root = await NodeFS.promises.realpath(bundleDir);
  for (const asset of assets) {
    const { relativePath } = asset;
    if (
      typeof relativePath !== "string" ||
      relativePath === "" ||
      NodePath.isAbsolute(relativePath)
    ) {
      throw new PublishError(
        "path_traversal",
        `Asset path ${String(relativePath)} must be relative.`,
      );
    }
    const resolved = NodePath.resolve(root, relativePath);
    if (!isInsideRoot(root, resolved)) {
      throw new PublishError(
        "path_traversal",
        `Asset ${relativePath} escapes the bundle directory.`,
      );
    }
    let real;
    try {
      real = await NodeFS.promises.realpath(resolved);
    } catch (error) {
      throw new PublishError(
        "asset_missing",
        `Asset ${relativePath} is missing from the bundle.`,
        { relativePath },
        { cause: error },
      );
    }
    if (!isInsideRoot(root, real)) {
      throw new PublishError(
        "path_traversal",
        `Asset ${relativePath} resolves outside the bundle directory.`,
      );
    }
    const stat = await NodeFS.promises.stat(real);
    if (!stat.isFile() || stat.size === 0) {
      throw new PublishError("asset_missing", `Asset ${relativePath} is not a non-empty file.`, {
        relativePath,
      });
    }
    if (stat.size > maxAssetBytes) {
      throw new PublishError(
        "asset_too_large",
        `Asset ${relativePath} is ${stat.size} bytes; the limit is ${maxAssetBytes}.`,
        { relativePath },
      );
    }
    const sha256 = await computeFileSha256(real);
    if (sha256 !== asset.sha256) {
      throw new PublishError(
        "asset_corrupt",
        `Asset ${relativePath} hashes to ${sha256}, but the manifest records ${asset.sha256}.`,
        { relativePath },
      );
    }
    asset.absolutePath = real;
    asset.bytes = stat.size;
  }
}

async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
  await NodeFS.promises.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await NodeFS.promises.rename(temporary, filePath);
}

async function readJournal(journalPath) {
  let raw;
  try {
    raw = await NodeFS.promises.readFile(journalPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new PublishError(
      "journal_unreadable",
      `Cannot read ${journalPath}.`,
      {},
      { cause: error },
    );
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new PublishError(
      "journal_unreadable",
      `${journalPath} is not valid JSON.`,
      {},
      { cause: error },
    );
  }
}

function newJournal({ repo, prNumber, manifestDigest, bundleId, headSha }) {
  return {
    schema: JOURNAL_SCHEMA,
    repo,
    prNumber,
    manifestDigest,
    bundleId,
    headSha,
    runId: NodeCrypto.randomBytes(8).toString("hex"),
    primaryCommentId: null,
    primaryCommentUrl: null,
    uploaded: {},
    uploadedVideos: {},
    attempts: 0,
    lastError: null,
    status: "initialized",
  };
}

const matchesJournalKey = (journal, key) =>
  journal?.schema === JOURNAL_SCHEMA &&
  journal.repo === key.repo &&
  journal.prNumber === key.prNumber &&
  journal.manifestDigest === key.manifestDigest;

function parseEvidenceMarker(body) {
  const start = body.indexOf(EVIDENCE_COMMENT_MARKER_PREFIX);
  if (start === -1) return null;
  const close = body.indexOf("-->", start);
  if (close === -1) return null;
  return parseMarkerAttributes(body.slice(start + EVIDENCE_COMMENT_MARKER_PREFIX.length, close));
}

const commentOrder = (left, right) => Number(left.id) - Number(right.id);

function evidenceComments(comments) {
  return comments
    .filter((comment) => comment.body.includes(EVIDENCE_COMMENT_MARKER_PREFIX))
    .toSorted(commentOrder);
}

function reconcileUploads({ comments, journal, assets, manifestDigest }) {
  const evidence = evidenceComments(comments);
  const live = new Map();
  const carriers = [];
  for (const comment of evidence) {
    const marker = parseEvidenceMarker(comment.body);
    if (marker === null) continue;
    const isCarrier = marker.run === journal.runId;
    if (isCarrier) carriers.push(comment);
    if (isCarrier || marker.digest === manifestDigest) {
      for (const [altKey, url] of parseHostedAttachmentsFromBody(comment.body))
        live.set(altKey, url);
    }
  }
  for (const [altKey, url] of Object.entries(journal.uploaded)) {
    if (!live.has(altKey) && evidence.some((comment) => comment.body.includes(url)))
      live.set(altKey, url);
  }
  const expectedKeys = new Set(assets.map((asset) => asset.altKey));
  const uploaded = new Map(
    Array.from(live).filter(
      ([altKey, url]) => expectedKeys.has(altKey) && HOSTED_ASSET_URL.test(url),
    ),
  );
  return { uploaded, carriers, evidence };
}

function renderCarrierBody({ manifest, manifestDigest, runId, part }) {
  return [
    `${EVIDENCE_COMMENT_MARKER_PREFIX} bundle=${manifest.bundleId} digest=${manifestDigest} run=${runId} part=${part} -->`,
    "",
    `Uploading PR visual evidence ${manifest.bundleId} (part ${part}).`,
    "",
  ].join("\n");
}

function renderVideoCarrierBody({ manifest, afterSha, videoKey }) {
  return [
    `${VIDEO_CARRIER_MARKER_PREFIX} head=${afterSha} bundle=${manifest.bundleId} asset=${videoKey} -->`,
    "",
    `PR visual evidence video ${videoKey}.`,
    "",
  ].join("\n");
}

function parseVideoCarrierMarker(body) {
  const start = body.indexOf(VIDEO_CARRIER_MARKER_PREFIX);
  if (start === -1) return null;
  const close = body.indexOf("-->", start);
  if (close === -1) return null;
  return parseMarkerAttributes(body.slice(start + VIDEO_CARRIER_MARKER_PREFIX.length, close));
}

function videoCarrierComments(comments) {
  return comments
    .filter((comment) => comment.body.includes(VIDEO_CARRIER_MARKER_PREFIX))
    .toSorted(commentOrder);
}

function standaloneHostedUrls(body) {
  const urls = new Set();
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    if (HOSTED_ASSET_URL.test(text)) urls.add(text);
  }
  return Array.from(urls);
}

/**
 * A video upload has no alt text to key it by, so each video gets its own
 * carrier comment whose marker names the asset. A carrier is trusted only when
 * it holds exactly one hosted URL, and that URL is on a line of its own; a
 * carrier with none (the upload failed) or several (it is ambiguous) is
 * ignored and the video is posted again.
 */
function reconcileVideoUploads({ comments, journal, videoAssets, manifest, manifestDigest }) {
  const wanted = new Map(videoAssets.map((asset) => [asset.altKey, asset]));
  const uploaded = new Map();
  const rejected = new Map();
  for (const comment of videoCarrierComments(comments)) {
    const marker = parseVideoCarrierMarker(comment.body);
    if (marker === null || marker.bundle !== manifest.bundleId || !wanted.has(marker.asset)) {
      continue;
    }
    if (uploaded.has(marker.asset)) continue;
    const standalone = standaloneHostedUrls(comment.body);
    const anywhere = findHostedUrls(comment.body);
    if (standalone.length === 1 && anywhere.length === 1) {
      uploaded.set(marker.asset, standalone[0]);
      rejected.delete(marker.asset);
    } else {
      rejected.set(
        marker.asset,
        `Video carrier comment ${comment.id} for ${marker.asset} holds ${anywhere.length} hosted URL(s); exactly one is required.`,
      );
    }
  }
  // The finished evidence record keeps a keyed reference for each hosted video.
  for (const comment of evidenceComments(comments)) {
    if (parseEvidenceMarker(comment.body)?.digest !== manifestDigest) continue;
    for (const [key, url] of parseVideoReferences(comment.body)) {
      if (wanted.has(key) && !uploaded.has(key) && HOSTED_ASSET_URL.test(url)) {
        uploaded.set(key, url);
        rejected.delete(key);
      }
    }
  }
  for (const [key, url] of Object.entries(journal.uploadedVideos ?? {})) {
    if (
      wanted.has(key) &&
      !uploaded.has(key) &&
      HOSTED_ASSET_URL.test(url) &&
      comments.some((comment) => comment.body.includes(url))
    ) {
      uploaded.set(key, url);
      rejected.delete(key);
    }
  }
  return { uploaded, rejected };
}

function foreignVideoCarriers(comments, manifest) {
  return videoCarrierComments(comments).filter((comment) => {
    const marker = parseVideoCarrierMarker(comment.body);
    return marker !== null && marker.bundle !== manifest.bundleId;
  });
}

function ensureEvidenceMarker(body, { manifest, manifestDigest, runId }) {
  const marker = parseEvidenceMarker(body);
  if (marker?.digest === manifestDigest && marker.bundle === manifest.bundleId) return body;
  const line = `${EVIDENCE_COMMENT_MARKER_PREFIX} bundle=${manifest.bundleId} digest=${manifestDigest} run=${runId} -->`;
  return `${line}\n\n${body}`;
}

function markSuperseded(body, commentUrl) {
  const line = `> **Superseded** by ${commentUrl}`;
  if (body.includes(line)) return body;
  return `${line}\n\n${body.replace(SUPERSEDED_LINE, "")}`;
}

function chunk(items, size) {
  const step = Math.max(1, Math.floor(size));
  const chunks = [];
  for (let index = 0; index < items.length; index += step) {
    chunks.push(items.slice(index, index + step));
  }
  return chunks;
}

function describeError(error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function assertNoLocalPaths(label, text) {
  const leaks = findLocalPathLeaks(text);
  if (leaks.length > 0) {
    throw new PublishError(
      "local_path_leak",
      `The ${label} exposes local paths: ${leaks.join(", ")}`,
      { leaks },
    );
  }
}

async function loadManifest(bundleDir) {
  const manifestPath = NodePath.join(bundleDir, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(await NodeFS.promises.readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new PublishError(
      "manifest_unreadable",
      `Cannot read ${manifestPath}.`,
      {},
      { cause: error },
    );
  }
  const validation = validateManifest(manifest);
  if (!validation.ok) {
    throw new PublishError(
      "invalid_manifest",
      `manifest.json is invalid: ${validation.errors.join("; ")}`,
      { errors: validation.errors },
    );
  }
  return manifest;
}

async function runPreflight({ bundleDir, maxAssetBytes, maxVideoBytes, gh }) {
  const manifest = await loadManifest(bundleDir);
  const assets = collectAssets(manifest);
  await verifyBundleAssets(bundleDir, assets, maxAssetBytes);
  const videoAssets = collectVideoAssets(manifest);
  await verifyBundleAssets(bundleDir, videoAssets, maxVideoBytes);

  const attach = await gh.checkAttachSupport();
  if (!attach.supported) {
    throw new PublishError(
      "attach_unsupported",
      "This gh has no `gh pr comment --attach`. Upgrade GitHub CLI, then retry.",
    );
  }
  const token = await gh.checkUserToken();
  if (!token.ok) {
    throw new PublishError(
      token.kind === "installation" ? "installation_token" : "missing_token",
      token.kind === "installation"
        ? "gh is using a GitHub Actions installation token (ghs_), which gh --attach rejects. Publish from a user-authenticated gh session."
        : "gh has no usable credentials. Run `gh auth login` as a user, then retry.",
    );
  }
  return { manifest, assets, videoAssets, manifestDigest: computeManifestDigest(manifest) };
}

export async function publishVisualBundle(options) {
  const {
    bundleDir,
    repo,
    prNumber,
    historical = false,
    dryRun = false,
    maxAssetBytes = 5 * 1024 * 1024,
    maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
    chunkSize = 40,
    maxUploadRetries = 2,
    fetchImpl,
    now = () => new Date(),
  } = options;
  const gh = options.gh ?? createDefaultGhClient();
  const journalPath = options.journalPath ?? NodePath.join(bundleDir, "publish-journal.json");

  const { manifest, assets, videoAssets, manifestDigest } = await runPreflight({
    bundleDir,
    maxAssetBytes,
    maxVideoBytes,
    gh,
  });
  const afterSha = manifest.revisions.after.sha;

  const pr = await gh.getPullRequest(repo, prNumber);
  if (!historical && afterSha !== pr.headSha) {
    throw new PublishError(
      "stale_bundle",
      `The bundle was captured at ${afterSha} but the PR head is ${pr.headSha}. Re-capture, or pass historical to publish it as history.`,
    );
  }

  const key = { repo, prNumber, manifestDigest };
  const stored = await readJournal(journalPath);
  const journal = matchesJournalKey(stored, key)
    ? stored
    : newJournal({ ...key, bundleId: manifest.bundleId, headSha: afterSha });
  const saveJournal = async (patch = {}) => {
    Object.assign(journal, patch);
    if (!dryRun) await writeJsonAtomic(journalPath, journal);
  };

  const verifyOptions = { repo, prNumber, manifest, historical, gh, fetchImpl };
  const expectedHeadSha = historical ? afterSha : pr.headSha;
  const livePrMarker = parseVisualsMarker(pr.body ?? "");
  const alreadyPublished =
    livePrMarker?.closed === true &&
    livePrMarker.head === afterSha &&
    livePrMarker.bundle === manifest.bundleId &&
    livePrMarker.digest === manifestDigest;
  if (alreadyPublished) {
    const base = {
      prNumber,
      commentId: journal.primaryCommentId,
      commentUrl: journal.primaryCommentUrl,
      headSha: pr.headSha,
      bundleId: manifest.bundleId,
      markerDigest: manifestDigest,
      uploadedAssets: [],
      reusedAssets: [...assets, ...videoAssets].map((asset) => asset.altKey),
      supersededCommentIds: [],
      reused: true,
    };
    if (dryRun) return { ok: true, dryRun: true, ...base, verified: null, verification: null };
    const verification = await verifyPublishedVisuals({ ...verifyOptions, expectedHeadSha });
    if (verification.ok) return { ok: true, ...base, verified: true, verification };
  }

  const comments = await gh.listIssueComments(repo, prNumber);
  const initial = reconcileUploads({ comments, journal, assets, manifestDigest });
  const initialVideos = reconcileVideoUploads({
    comments,
    journal,
    videoAssets,
    manifest,
    manifestDigest,
  });

  if (dryRun) {
    const placeholderUrls = new Map(
      [...assets, ...videoAssets].map((asset) => [asset.relativePath, DRY_RUN_ASSET_URL]),
    );
    const placeholderComment = `https://github.com/${repo}/pull/${prNumber}#issuecomment-0`;
    const block = renderPrVisualsMarkdown({
      manifest,
      hostedUrlsByRelativePath: toHostedUrlRecord(placeholderUrls),
      commentUrl: placeholderComment,
      historical,
    });
    return {
      ok: true,
      dryRun: true,
      reused: false,
      prNumber,
      headSha: pr.headSha,
      bundleId: manifest.bundleId,
      markerDigest: manifestDigest,
      plannedUploads: [
        ...assets
          .filter((asset) => !initial.uploaded.has(asset.altKey))
          .map(({ altKey, relativePath, bytes, sha256 }) => ({
            altKey,
            relativePath,
            bytes,
            sha256,
          })),
        ...videoAssets
          .filter((asset) => !initialVideos.uploaded.has(asset.altKey))
          .map(({ altKey, relativePath, bytes, sha256 }) => ({
            altKey,
            kind: "video",
            relativePath,
            bytes,
            sha256,
          })),
      ],
      reusableAssets: [...initial.uploaded.keys(), ...initialVideos.uploaded.keys()],
      priorEvidenceCommentIds: initial.evidence.map((comment) => comment.id),
      nextBody: spliceVisualsSection(pr.body ?? "", block),
    };
  }

  await saveJournal({ status: "uploading", headSha: afterSha });
  const reusedAssets = [...initial.uploaded.keys(), ...initialVideos.uploaded.keys()];
  const missingFrom = (uploaded) => assets.filter((asset) => !uploaded.has(asset.altKey));
  const missingVideosFrom = (uploaded) =>
    videoAssets.filter((asset) => !uploaded.has(asset.altKey));
  const failUploadIncomplete = async (missing) => {
    await saveJournal({ status: "upload_incomplete" });
    const missingIds = missing.map((asset) => asset.altKey);
    throw new PublishError(
      "upload_incomplete",
      `Hosted URLs are still missing for ${missingIds.join(", ")}. Progress is saved in ${journalPath}; rerun to resume. Last gh error: ${journal.lastError ?? "none"}`,
      { missing: missingIds, journalPath, lastError: journal.lastError },
    );
  };
  let state = initial;
  let latestComments = comments;
  let part = state.carriers.length;

  for (let attempt = 0; attempt <= maxUploadRetries; attempt += 1) {
    const missing = missingFrom(state.uploaded);
    if (missing.length === 0) break;
    await saveJournal({ attempts: journal.attempts + 1 });
    for (const group of chunk(missing, chunkSize)) {
      part += 1;
      try {
        await gh.postCommentWithAttachments(
          repo,
          prNumber,
          renderCarrierBody({ manifest, manifestDigest, runId: journal.runId, part }),
          group.map(({ altKey, absolutePath, relativePath }) => ({
            altKey,
            absolutePath,
            relativePath,
          })),
        );
      } catch (error) {
        if (error instanceof PublishError && error.code !== "gh_failed") throw error;
        await saveJournal({ lastError: describeError(error) });
      }
      latestComments = await gh.listIssueComments(repo, prNumber);
      state = reconcileUploads({ comments: latestComments, journal, assets, manifestDigest });
      await saveJournal({ uploaded: Object.fromEntries(state.uploaded) });
    }
  }

  const stillMissing = missingFrom(state.uploaded);
  if (stillMissing.length > 0) await failUploadIncomplete(stillMissing);

  // Each video goes up in its own carrier comment, after the PNGs are safely hosted.
  let videoState = initialVideos;
  for (let attempt = 0; attempt <= maxUploadRetries; attempt += 1) {
    const missingVideos = missingVideosFrom(videoState.uploaded);
    if (missingVideos.length === 0) break;
    await saveJournal({ attempts: journal.attempts + 1 });
    for (const video of missingVideos) {
      try {
        await gh.postCommentWithAttachments(
          repo,
          prNumber,
          renderVideoCarrierBody({ manifest, afterSha, videoKey: video.altKey }),
          [
            {
              altKey: null,
              absolutePath: video.absolutePath,
              filePath: video.absolutePath,
              relativePath: video.relativePath,
            },
          ],
        );
      } catch (error) {
        if (error instanceof PublishError && error.code !== "gh_failed") throw error;
        await saveJournal({ lastError: describeError(error) });
      }
      latestComments = await gh.listIssueComments(repo, prNumber);
      videoState = reconcileVideoUploads({
        comments: latestComments,
        journal,
        videoAssets,
        manifest,
        manifestDigest,
      });
      const problem = videoState.rejected.get(video.altKey);
      if (!videoState.uploaded.has(video.altKey) && problem !== undefined) {
        await saveJournal({ lastError: problem });
      }
      await saveJournal({ uploadedVideos: Object.fromEntries(videoState.uploaded) });
    }
  }
  const stillMissingVideos = missingVideosFrom(videoState.uploaded);
  if (stillMissingVideos.length > 0) await failUploadIncomplete(stillMissingVideos);

  const uploadedAssets = [
    ...assets.filter((asset) => !initial.uploaded.has(asset.altKey)),
    ...videoAssets.filter((asset) => !initialVideos.uploaded.has(asset.altKey)),
  ].map((asset) => asset.altKey);

  const primary =
    state.evidence.find((comment) => String(comment.id) === String(journal.primaryCommentId)) ??
    state.carriers[0] ??
    state.evidence.find((comment) => parseEvidenceMarker(comment.body)?.digest === manifestDigest);
  if (primary === undefined) {
    throw new PublishError(
      "evidence_comment_missing",
      "No evidence comment carries the uploaded assets.",
    );
  }

  const hostedUrls = new Map([
    ...assets.map((asset) => [asset.relativePath, state.uploaded.get(asset.altKey)]),
    ...videoAssets.map((asset) => [asset.relativePath, videoState.uploaded.get(asset.altKey)]),
  ]);
  const hostedUrlsByRelativePath = toHostedUrlRecord(hostedUrls);
  const finalBody = ensureEvidenceMarker(
    renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath, supersededByUrl: null }),
    { manifest, manifestDigest, runId: journal.runId },
  );
  assertNoLocalPaths("evidence comment", finalBody);
  const finalComment = await gh.updateIssueComment(repo, primary.id, finalBody);
  const commentUrl = finalComment?.url ?? primary.url;
  await saveJournal({
    primaryCommentId: primary.id,
    primaryCommentUrl: commentUrl,
    status: "comment_final",
  });

  const supersededCommentIds = [];
  for (const prior of state.evidence) {
    const marker = parseEvidenceMarker(prior.body);
    const sameEvidence = marker?.run === journal.runId || marker?.digest === manifestDigest;
    if (String(prior.id) === String(primary.id) || sameEvidence) continue;
    const next = markSuperseded(prior.body, commentUrl);
    if (next !== prior.body) await gh.updateIssueComment(repo, prior.id, next);
    supersededCommentIds.push(prior.id);
  }
  for (const carrier of foreignVideoCarriers(latestComments, manifest)) {
    const next = markSuperseded(carrier.body, commentUrl);
    if (next !== carrier.body) await gh.updateIssueComment(repo, carrier.id, next);
    supersededCommentIds.push(carrier.id);
  }

  const preimage1 = await gh.getPullRequest(repo, prNumber);
  if (preimage1.headSha !== pr.headSha) {
    throw new PublishError(
      "head_moved",
      `The PR head moved from ${pr.headSha} to ${preimage1.headSha}; rerun against the new head.`,
    );
  }
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath,
    commentUrl,
    historical,
  });
  const nextBody = spliceVisualsSection(preimage1.body ?? "", block);
  const preimage2 = await gh.getPullRequest(repo, prNumber);
  if (preimage2.body !== preimage1.body || preimage2.headSha !== preimage1.headSha) {
    throw new PublishError(
      "concurrent_pr_body_edit",
      "The PR changed while the visuals section was being prepared; nothing was written. Rerun to retry.",
    );
  }
  if (nextBody !== preimage2.body) await gh.updatePullRequestBody(repo, prNumber, nextBody);
  await saveJournal({ status: "body_written" });

  const verification = await verifyPublishedVisuals({
    ...verifyOptions,
    expectedHeadSha,
    hostedUrlsByRelativePath,
  });
  const result = {
    ok: verification.ok,
    prNumber,
    commentId: primary.id,
    commentUrl,
    headSha: pr.headSha,
    bundleId: manifest.bundleId,
    markerDigest: manifestDigest,
    uploadedAssets,
    reusedAssets,
    supersededCommentIds,
    verified: verification.ok,
    verification,
  };
  await saveJournal({ status: verification.ok ? "published" : "verification_failed" });
  await writeJsonAtomic(NodePath.join(bundleDir, "publish-receipt.json"), {
    schema: RECEIPT_SCHEMA,
    repo,
    publishedAt: now().toISOString(),
    hostedUrlsByRelativePath,
    ...result,
  });
  return result;
}
