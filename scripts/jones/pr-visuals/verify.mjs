import {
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

export function extractImgTagsFromHtml(bodyHtml) {
  if (typeof bodyHtml !== "string") return [];
  const tags = [];
  for (const tag of bodyHtml.matchAll(/<img\b[^>]*>/gi)) {
    const attributes = {};
    for (const attribute of tag[0].matchAll(
      /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
    )) {
      attributes[attribute[1].toLowerCase()] = decodeHtmlEntities(
        attribute[2] ?? attribute[3] ?? "",
      );
    }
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
  const lookupHostedUrl = asUrlLookup(hostedUrlsByRelativePath);
  const expectedSheetUrls = [];
  if (blockIsUsable && manifest) {
    const frames = Array.isArray(manifest.frames) ? manifest.frames : [];
    for (const frame of frames) {
      const relativePath = frame?.sheet?.relativePath;
      const expected = relativePath === undefined ? undefined : lookupHostedUrl(relativePath);
      if (expected === undefined) continue;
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
    if (blockUrls.length < frames.length) {
      fail(
        "frame_urls_missing",
        `The visuals block links ${blockUrls.length} hosted assets for ${frames.length} frames.`,
      );
    }
  }
  const expectedUrls = Array.from(new Set([...blockUrls, ...expectedSheetUrls]));

  const tags = extractImgTagsFromHtml(rendered.bodyHtml);
  const unmatched = expectedUrls.filter(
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

  const verifiedAssets = [];
  for (const url of expectedUrls) {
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
    } else if (!/^(?:image|video)\//i.test(result.contentType)) {
      fail("asset_content_type", `${url} served ${result.contentType || "no content type"}.`, {
        url,
        contentType: result.contentType,
      });
    } else if (result.bytes === 0) {
      fail("asset_empty", `${url} returned zero bytes.`, { url });
    } else {
      verifiedAssets.push(result);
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
    renderedImgCount: tags.length,
    verifiedAssets,
    failures,
  };
}
