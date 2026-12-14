import {
  VIDEO_KEY_MARKER_PREFIX,
  VISUALS_MARKER_END,
  VISUALS_MARKER_START_PREFIX,
  computeManifestDigest,
} from "./manifest.mjs";

const HOSTED_URL_PATTERN =
  /https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[A-Za-z0-9._~%/-]+/g;
const LOCAL_PATH_PATTERN =
  /file:\/\/|(?<=^|[\s"'`(<=\]])\/(?:Users|home|tmp|var|private)\/|\b[A-Za-z]:\\(?:Users|Windows|Temp)\\/gm;
const REDIRECTED_IMAGE_HOSTS = new Set([
  "camo.githubusercontent.com",
  "private-user-images.githubusercontent.com",
  "user-images.githubusercontent.com",
]);
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
// A hosted video sits in the block as a bare URL line (which GitHub renders as a
// <video>) or a labelled link, never as an image.
const BLOCK_IMAGE_MARKDOWN =
  /!\[[^\]]*\]\((https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[A-Za-z0-9._~%/-]+)[^)]*\)/g;
const BLOCK_VIDEO_LINK_MARKDOWN =
  /(?<!!)\[[^\]]*\]\((https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9._~%/-]+)\)/g;
const STANDALONE_ASSET_LINE =
  /^https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9._~%/-]+$/;
const ATTACHMENT_ASSET_PREFIX = "https://github.com/user-attachments/assets/";
const MIN_ATTACHMENT_ID_LENGTH = 16;
const ATTRIBUTE_PATTERN = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function findLocalPathLeaks(text) {
  if (typeof text !== "string") return [];
  return Array.from(text.matchAll(LOCAL_PATH_PATTERN), (match) => match[0].trim());
}

export function findHostedUrls(text) {
  if (typeof text !== "string") return [];
  return Array.from(new Set(text.match(HOSTED_URL_PATTERN) ?? []));
}

const MARKER_START_AT_LINE_START = new RegExp(
  `^${VISUALS_MARKER_START_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
  "gm",
);

// Only a line-initial marker counts, so prose or code spans that quote the
// marker text cannot be mistaken for the block.
export function findMarkerStartIndexes(text) {
  if (typeof text !== "string") return [];
  return Array.from(text.matchAll(MARKER_START_AT_LINE_START), (match) => match.index);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Reads the keyed `jones-visual-video` comments an evidence record keeps, one
 * per hosted video, as a map from asset key to hosted URL.
 */
export function parseVideoReferences(text) {
  const found = new Map();
  if (typeof text !== "string") return found;
  const pattern = new RegExp(
    `${escapeRegExp(VIDEO_KEY_MARKER_PREFIX)}\\s+asset=(\\S+)\\s+url=(\\S+)\\s+-->`,
    "g",
  );
  for (const match of text.matchAll(pattern)) found.set(match[1], match[2]);
  return found;
}

export function parseMarkerAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(/([A-Za-z][\w-]*)=("[^"]*"|[^\s"]+)/g)) {
    attributes[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return attributes;
}

/**
 * Returns null when the body has no begin marker. An unclosed block comes back
 * with `closed: false` so the caller can name that failure precisely.
 */
export function parseVisualsMarker(body) {
  const text = typeof body === "string" ? body : "";
  const [startIndex] = findMarkerStartIndexes(text);
  if (startIndex === undefined) return null;
  const openClose = text.indexOf("-->", startIndex);
  const attributes =
    openClose === -1
      ? {}
      : parseMarkerAttributes(
          text.slice(startIndex + VISUALS_MARKER_START_PREFIX.length, openClose),
        );
  const endMarkerIndex = openClose === -1 ? -1 : text.indexOf(VISUALS_MARKER_END, openClose + 3);
  const closed = endMarkerIndex !== -1;
  const endIndex = closed ? endMarkerIndex + VISUALS_MARKER_END.length : text.length;
  return {
    head: attributes.head ?? null,
    bundle: attributes.bundle ?? null,
    digest: attributes.digest ?? null,
    startIndex,
    endIndex,
    closed,
    block: text.slice(startIndex, endIndex),
  };
}

function decodeHtmlEntities(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseTagAttributes(tagText) {
  const attributes = {};
  for (const attribute of tagText.matchAll(ATTRIBUTE_PATTERN)) {
    attributes[attribute[1].toLowerCase()] = decodeHtmlEntities(attribute[2] ?? attribute[3] ?? "");
  }
  return attributes;
}

export function extractImgTagsFromHtml(bodyHtml) {
  if (typeof bodyHtml !== "string") return [];
  const tags = [];
  for (const tag of bodyHtml.matchAll(/<img\b[^>]*>/gi)) {
    const attributes = parseTagAttributes(tag[0]);
    tags.push({
      src: attributes.src ?? null,
      canonicalSrc: attributes["data-canonical-src"] ?? null,
      alt: attributes.alt ?? null,
    });
  }
  return tags;
}

export function extractImgSrcsFromHtml(bodyHtml) {
  return extractImgTagsFromHtml(bodyHtml)
    .map((tag) => tag.src ?? tag.canonicalSrc)
    .filter((src) => src !== null);
}

/**
 * Every place GitHub's rendered body can carry a hosted video: a <video> src or
 * data-canonical-src, a <source> nested in a <video>, or an attachment link
 * where the player did not render. <img> tags are never video evidence.
 */
export function extractVideoRefsFromHtml(bodyHtml) {
  if (typeof bodyHtml !== "string") return [];
  const refs = [];
  const collect = (element, tagText) => {
    const attributes = parseTagAttributes(tagText);
    for (const key of ["src", "data-canonical-src"]) {
      if (attributes[key]) refs.push({ element, url: attributes[key] });
    }
  };
  const lowered = bodyHtml.toLowerCase();
  for (const open of bodyHtml.matchAll(/<video\b[^>]*>/gi)) {
    collect("video", open[0]);
    const innerStart = open.index + open[0].length;
    const closeIndex = lowered.indexOf("</video>", innerStart);
    const inner = bodyHtml.slice(innerStart, closeIndex === -1 ? bodyHtml.length : closeIndex);
    for (const source of inner.matchAll(/<source\b[^>]*>/gi)) collect("source", source[0]);
  }
  for (const anchor of bodyHtml.matchAll(/<a\b[^>]*>/gi)) {
    const href = parseTagAttributes(anchor[0]).href;
    if (href?.startsWith(ATTACHMENT_ASSET_PREFIX)) refs.push({ element: "a", url: href });
  }
  return refs;
}

export function extractVideoUrlsFromHtml(bodyHtml) {
  return Array.from(new Set(extractVideoRefsFromHtml(bodyHtml).map((ref) => ref.url)));
}

function attachmentId(url) {
  const match = /\/user-attachments\/assets\/([A-Za-z0-9-]+)/.exec(url);
  return match === null ? null : match[1];
}

// The signed CDN URL GitHub renders keeps the attachment UUID, so it identifies the
// upload even when the rendered src differs from the hosted URL.
function videoUrlMatches(candidate, expected) {
  if (candidate === expected) return true;
  const id = attachmentId(expected);
  return (
    id !== null &&
    id.length >= MIN_ATTACHMENT_ID_LENGTH &&
    candidate.toLowerCase().includes(id.toLowerCase())
  );
}

function findVideoUrlsInBlock(block) {
  const imageUrls = new Set();
  for (const match of block.matchAll(BLOCK_IMAGE_MARKDOWN)) imageUrls.add(match[1]);
  for (const tag of extractImgTagsFromHtml(block)) {
    for (const url of [tag.src, tag.canonicalSrc]) if (url) imageUrls.add(url);
  }
  const videoUrls = new Set();
  for (const line of block.split(/\r?\n/)) {
    const text = line.trim();
    if (STANDALONE_ASSET_LINE.test(text)) videoUrls.add(text);
  }
  for (const match of block.matchAll(BLOCK_VIDEO_LINK_MARKDOWN)) videoUrls.add(match[1]);
  return new Set(Array.from(videoUrls).filter((url) => !imageUrls.has(url)));
}

function isRedirectedImageHost(src) {
  try {
    return REDIRECTED_IMAGE_HOSTS.has(new URL(src).hostname);
  } catch {
    return false;
  }
}

function asUrlLookup(hostedUrlsByRelativePath) {
  if (hostedUrlsByRelativePath instanceof Map) return (key) => hostedUrlsByRelativePath.get(key);
  if (hostedUrlsByRelativePath && typeof hostedUrlsByRelativePath === "object") {
    return (key) => hostedUrlsByRelativePath[key];
  }
  return () => undefined;
}

async function inspectHostedAsset(url, { fetchImpl, timeoutMs, headers }) {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = response.headers.get("content-type") ?? "";
    const bytes = (await response.arrayBuffer()).byteLength;
    return { url, status: response.status, contentType, bytes };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { url, error: `request failed: ${reason}` };
  }
}

async function resolveGh(gh) {
  if (gh) return gh;
  const { createDefaultGhClient } = await import("./publish.mjs");
  return createDefaultGhClient();
}

export async function verifyPublishedVisuals(options) {
  const {
    repo,
    prNumber,
    manifest,
    expectedHeadSha,
    historical = false,
    hostedUrlsByRelativePath,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    fetchHeaders,
  } = options;
  const gh = await resolveGh(options.gh);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const failures = [];
  const fail = (code, message, extra = {}) => failures.push({ code, message, ...extra });

  const livePr = await gh.getPullRequest(repo, prNumber);
  const rendered = await gh.getPullRequestRendered(repo, prNumber);
  const marker = parseVisualsMarker(livePr.body ?? "");

  if (marker === null) {
    fail("marker_missing", "The PR body has no jones-visual-evidence begin marker.");
  } else if (!marker.closed) {
    fail("marker_unclosed", "The jones-visual-evidence block has no end marker.");
  } else if (marker.head === null || marker.bundle === null || marker.digest === null) {
    fail("marker_malformed", "The begin marker must carry head, bundle and digest attributes.");
  }

  const blockIsUsable = marker !== null && marker.closed;
  if (blockIsUsable) {
    const leaks = findLocalPathLeaks(marker.block);
    if (leaks.length > 0) {
      fail("local_path_leak", `The visuals block exposes local paths: ${leaks.join(", ")}`, {
        leaks,
      });
    }

    if (!historical && marker.head !== livePr.headSha) {
      fail(
        "stale_marker_head",
        `The visuals marker is for ${marker.head} but the PR head is ${livePr.headSha}.`,
      );
    }
    if (!historical && expectedHeadSha && livePr.headSha !== expectedHeadSha) {
      fail(
        "head_moved",
        `The PR head moved from ${expectedHeadSha} to ${livePr.headSha} during publication.`,
      );
    }
    const historicalHead = expectedHeadSha ?? manifest?.revisions?.after?.sha;
    if (historical && historicalHead && marker.head !== historicalHead) {
      fail(
        "stale_marker_head",
        `The visuals marker is for ${marker.head} but the expected revision is ${historicalHead}.`,
      );
    }
    if (manifest) {
      if (marker.bundle !== manifest.bundleId) {
        fail(
          "marker_bundle_mismatch",
          `The marker bundle is ${marker.bundle}, not ${manifest.bundleId}.`,
        );
      }
      if (marker.digest !== computeManifestDigest(manifest)) {
        fail("marker_digest_mismatch", "The marker digest does not match the manifest.");
      }
    }
  }

  const blockUrls = blockIsUsable ? findHostedUrls(marker.block) : [];
  const blockVideoUrls = blockIsUsable ? findVideoUrlsInBlock(marker.block) : new Set();
  const lookupHostedUrl = asUrlLookup(hostedUrlsByRelativePath);
  const expectedSheetUrls = [];
  const manifestVideoUrls = [];
  if (blockIsUsable && manifest) {
    const frames = Array.isArray(manifest.frames) ? manifest.frames : [];
    for (const frame of frames) {
      const relativePath = frame?.sheet?.relativePath;
      const expected = relativePath === undefined ? undefined : lookupHostedUrl(relativePath);
      if (expected !== undefined) {
        expectedSheetUrls.push(expected);
        if (!blockUrls.includes(expected)) {
          fail(
            "sheet_url_missing",
            `The visuals block does not link the sheet for ${frame.frameId}.`,
            {
              frameId: frame.frameId,
              url: expected,
            },
          );
        }
      }
      const videoPath = frame?.video?.relativePath;
      const expectedVideo = videoPath === undefined ? undefined : lookupHostedUrl(videoPath);
      if (expectedVideo !== undefined) {
        manifestVideoUrls.push(expectedVideo);
        if (!blockUrls.includes(expectedVideo)) {
          fail(
            "video_url_missing",
            `The visuals block does not link the video for ${frame.frameId}.`,
            { frameId: frame.frameId, url: expectedVideo },
          );
        }
      }
    }
    // Every frame needs an image of its own; a video URL cannot stand in for one.
    const blockVideoSet = new Set([...blockVideoUrls, ...manifestVideoUrls]);
    const blockImageCount = blockUrls.filter((url) => !blockVideoSet.has(url)).length;
    if (blockImageCount < frames.length) {
      fail(
        "frame_urls_missing",
        `The visuals block links ${blockImageCount} hosted assets for ${frames.length} frames.`,
      );
    }
  }
  const expectedUrls = Array.from(
    new Set([...blockUrls, ...expectedSheetUrls, ...manifestVideoUrls]),
  );
  const videoUrls = Array.from(new Set([...blockVideoUrls, ...manifestVideoUrls]));
  const videoUrlSet = new Set(videoUrls);
  const imageUrls = expectedUrls.filter((url) => !videoUrlSet.has(url));

  const tags = extractImgTagsFromHtml(rendered.bodyHtml);
  const unmatched = imageUrls.filter(
    (url) => !tags.some((tag) => tag.src === url || tag.canonicalSrc === url),
  );
  const redirectedPool = tags.filter(
    (tag) =>
      tag.src !== null &&
      isRedirectedImageHost(tag.src) &&
      !expectedUrls.includes(tag.canonicalSrc ?? ""),
  ).length;
  const missingFromRender = unmatched.slice(redirectedPool);
  if (blockIsUsable && missingFromRender.length > 0) {
    fail("rendered_img_missing", "The rendered PR body has no <img> for these hosted assets.", {
      urls: missingFromRender,
    });
  }

  const videoRefs = extractVideoRefsFromHtml(rendered.bodyHtml);
  const missingVideos = videoUrls.filter(
    (url) => !videoRefs.some((ref) => videoUrlMatches(ref.url, url)),
  );
  if (blockIsUsable && missingVideos.length > 0) {
    fail(
      "rendered_video_missing",
      "The rendered PR body has no <video> or attachment link for these hosted videos.",
      { urls: missingVideos },
    );
  }

  const verifiedAssets = [];
  for (const url of expectedUrls) {
    const isVideo = videoUrlSet.has(url);
    const result = await inspectHostedAsset(url, {
      fetchImpl,
      timeoutMs: fetchTimeoutMs,
      headers: fetchHeaders,
    });
    if (result.error !== undefined) {
      fail("asset_fetch_error", `${url}: ${result.error}`, { url });
    } else if (result.status !== 200) {
      fail("asset_http_status", `${url} returned HTTP ${result.status}.`, {
        url,
        status: result.status,
      });
    } else if (!(isVideo ? /^video\//i : /^(?:image|video)\//i).test(result.contentType)) {
      fail("asset_content_type", `${url} served ${result.contentType || "no content type"}.`, {
        url,
        contentType: result.contentType,
        ...(isVideo ? { kind: "video" } : {}),
      });
    } else if (result.bytes === 0) {
      fail("asset_empty", `${url} returned zero bytes.`, { url });
    } else {
      verifiedAssets.push(isVideo ? { ...result, kind: "video" } : result);
    }
  }

  return {
    ok: failures.length === 0,
    prNumber,
    liveHeadSha: livePr.headSha,
    markerHeadSha: marker?.head ?? null,
    markerBundleId: marker?.bundle ?? null,
    markerDigest: marker?.digest ?? null,
    expectedUrls,
    expectedVideoUrls: videoUrls,
    renderedImgCount: tags.length,
    renderedVideoCount: videoRefs.filter((ref) => ref.element === "video").length,
    verifiedAssets,
    failures,
  };
}
