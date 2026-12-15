import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  CAMERA_OVERLAY_PATHS,
  exportRevisionTree,
  listChangedFiles,
  overlayCameraFiles,
  pairSideResults,
  resolveMergeBaseAndHead,
} from "./export-tree.mjs";
import {
  ASSET_KINDS,
  EVIDENCE_COMMENT_MARKER_PREFIX,
  ManifestValidationError,
  SCHEMA_VERSION,
  SIDE_RESULT_SCHEMA,
  VIDEO_CARRIER_MARKER_PREFIX,
  VIDEO_KEY_MARKER_PREFIX,
  VISUALS_MARKER_END,
  VISUALS_MARKER_START_PREFIX,
  buildManifest,
  canonicalJson,
  computeBufferSha256,
  computeBundleId,
  computeFileSha256,
  computeManifestDigest,
  formatAttachAltKey,
  formatDeltaPercent,
  formatVideoAltKey,
  renderEvidenceCommentMarkdown,
  renderPrVisualsMarkdown,
  serializeManifest,
  validateManifest,
} from "./manifest.mjs";
import {
  findHostedUrls,
  findLocalPathLeaks,
  parseVideoReferences,
  parseVisualsMarker,
} from "./verify.mjs";

const BEFORE_SHA = "a".repeat(40);
const AFTER_SHA = "b".repeat(40);
const CAMERA_SHA = "c".repeat(40);
const GENERATED_AT = "2026-03-17T19:12:28.000Z";
const COMMENT_URL = "https://github.com/Jones-Systems/Jones-Code/pull/1700#issuecomment-123456789";

const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-visuals-manifest-test-"));
NodeTest.after(() => {
  NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
});

function hex(seed) {
  return seed.repeat(64).slice(0, 64);
}

function asset(relativePath, seed, width = 2880, height = 1800) {
  return { relativePath, sha256: hex(seed), bytes: 1000 + width, width, height };
}

function pairedFrame() {
  const id = "chatThreadLinks--dark";
  return {
    frameId: id,
    scenarioId: "chatThreadLinks",
    baseFrameKey: "chatThreadLinks",
    title: "Chat Thread & Link Chips",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    anchorLabel: null,
    outcome: "paired",
    metrics: {
      changedPixels: 6240,
      totalPixels: 5184000,
      diffRatio: 6240 / 5184000,
      dimensionsChanged: false,
      bounds: { minX: 10, minY: 20, maxX: 300, maxY: 90 },
    },
    before: asset(`frames/${id}/before.png`, "1"),
    after: asset(`frames/${id}/after.png`, "2"),
    diff: asset(`frames/${id}/diff.png`, "3"),
    sheet: asset(`frames/${id}/sheet.png`, "4", 2600, 1000),
  };
}

function anchoredFrame() {
  const id = "threadDetailsSideChat--details-panel--dark";
  return {
    frameId: id,
    scenarioId: "threadDetailsSideChat",
    baseFrameKey: "threadDetailsSideChat--details-panel",
    title: "Thread Details: Start Side Chat",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    anchorLabel: "Start Side Chat is not present on base",
    outcome: "anchored",
    metrics: {
      changedPixels: 15000,
      totalPixels: 5184000,
      diffRatio: 15000 / 5184000,
      dimensionsChanged: false,
      bounds: { minX: 400, minY: 300, maxX: 900, maxY: 380 },
    },
    before: asset(`frames/${id}/before.png`, "5"),
    after: asset(`frames/${id}/after.png`, "6"),
    diff: asset(`frames/${id}/diff.png`, "7"),
    sheet: asset(`frames/${id}/sheet.png`, "8", 2600, 1000),
  };
}

function headOnlyFrame() {
  const id = "threadDetailsSideChat--side-chat-open--dark";
  return {
    frameId: id,
    scenarioId: "threadDetailsSideChat",
    baseFrameKey: "threadDetailsSideChat--side-chat-open",
    title: "Side Chat Open",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    anchorLabel: "Side chat does not exist on base",
    outcome: "head-only",
    metrics: null,
    after: asset(`frames/${id}/after.png`, "9"),
    sheet: asset(`frames/${id}/sheet.png`, "e", 1600, 1000),
  };
}

function unchangedFrame() {
  const id = "sidebarWorkspace--dark";
  return {
    frameId: id,
    scenarioId: "sidebarWorkspace",
    baseFrameKey: "sidebarWorkspace",
    title: "Sidebar & Workspace Hierarchy",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    anchorLabel: null,
    outcome: "unchanged",
    metrics: {
      changedPixels: 0,
      totalPixels: 5184000,
      diffRatio: 0,
      dimensionsChanged: false,
      bounds: null,
    },
    before: asset(`frames/${id}/before.png`, "f"),
    after: asset(`frames/${id}/after.png`, "f"),
  };
}

function manifestInput(overrides = {}) {
  return {
    mode: "source-diff",
    tier: "tier1-web-vitest",
    revisions: {
      before: { sha: BEFORE_SHA },
      after: { sha: AFTER_SHA },
      camera: { sha: CAMERA_SHA, source: "sha", overlayFilesSha256: hex("d"), dirty: false },
    },
    environment: {
      os: "linux",
      arch: "x64",
      chromiumVersion: "141.0.7390.37",
      dpr: 2,
      locale: "en-US",
      timezone: "UTC",
    },
    coverageLimits: [
      "Tier 1 renders the real AppRoot in headless Chromium against a fake environment.",
      "Only the listed scenarios and themes were captured.",
    ],
    frames: [pairedFrame(), anchoredFrame(), headOnlyFrame(), unchangedFrame()],
    generatedAt: GENERATED_AT,
    ...overrides,
  };
}

function makeManifest(overrides) {
  return buildManifest(manifestInput(overrides));
}

function hostedUrls(manifest) {
  const urls = {};
  let index = 0;
  for (const frame of manifest.frames) {
    for (const kind of ASSET_KINDS) {
      const reference = frame[kind];
      if (!reference) continue;
      index += 1;
      urls[reference.relativePath] =
        `https://github.com/user-attachments/assets/00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    }
  }
  return urls;
}

function invalidReason(mutate) {
  const draft = structuredClone(makeManifest());
  mutate(draft);
  const result = validateManifest(draft);
  NodeAssert.equal(result.ok, false);
  return result.errors.join("\n");
}

NodeTest.test("the shared contract constants keep their published values", () => {
  NodeAssert.equal(SCHEMA_VERSION, "jones-pr-visual-evidence/v1");
  NodeAssert.equal(SIDE_RESULT_SCHEMA, "jones-pr-visual-side-result/v1");
  NodeAssert.equal(VISUALS_MARKER_START_PREFIX, "<!-- jones-visual-evidence:begin");
  NodeAssert.equal(VISUALS_MARKER_END, "<!-- jones-visual-evidence:end -->");
  NodeAssert.equal(EVIDENCE_COMMENT_MARKER_PREFIX, "<!-- jones-visual-evidence-record");
  NodeAssert.deepEqual([...ASSET_KINDS], ["sheet", "before", "after", "diff"]);
});

NodeTest.test("a built manifest is valid and counts its outcomes", () => {
  const manifest = makeManifest();
  NodeAssert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
  NodeAssert.equal(manifest.schema, SCHEMA_VERSION);
  NodeAssert.deepEqual(manifest.summary, {
    frameCount: 4,
    paired: 1,
    anchored: 1,
    headOnly: 1,
    unchanged: 1,
  });
});

NodeTest.test("single-revision manifests may reuse one SHA for both sides", () => {
  const manifest = makeManifest({
    mode: "single-revision",
    revisions: { before: { sha: AFTER_SHA }, after: { sha: AFTER_SHA } },
    frames: [headOnlyFrame()],
  });
  NodeAssert.equal(validateManifest(manifest).ok, true);
});

NodeTest.test("a source-diff manifest rejects identical before and after revisions", () => {
  NodeAssert.match(
    invalidReason((draft) => {
      draft.revisions.before.sha = draft.revisions.after.sha;
    }),
    /different before and after revisions/,
  );
});

NodeTest.test("validateManifest names each missing or malformed field", () => {
  NodeAssert.deepEqual(validateManifest(null).ok, false);
  NodeAssert.deepEqual(validateManifest([]).ok, false);
  NodeAssert.match(
    invalidReason((draft) => (draft.schema = "other/v9")),
    /schema must be jones-pr-visual-evidence\/v1/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.bundleId = "")),
    /bundleId/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.bundleId = "has space")),
    /bundleId/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.mode = "diff")),
    /mode must be one of source-diff, single-revision/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.tier = "tier9")),
    /tier must be one of tier1-web-vitest/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.revisions.before.sha = "abc123")),
    /revisions\.before\.sha must be a 40-character/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.revisions.after.sha = "B".repeat(40))),
    /revisions\.after\.sha must be a 40-character/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.environment.dpr),
    /environment\.dpr/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.environment.os = "")),
    /environment\.os/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.environment.arch),
    /environment\.arch/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.environment.chromiumVersion),
    /environment\.chromiumVersion/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.coverageLimits = [])),
    /coverageLimits must be a non-empty list/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames = [])),
    /frames must be a non-empty list/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.generatedAt = "yesterday")),
    /generatedAt/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.revisions.camera.sha = "nope")),
    /revisions\.camera\.sha/,
  );
});

NodeTest.test("validateManifest checks every frame outcome and asset descriptor", () => {
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].outcome = "weird")),
    /frames\[0\]\.outcome must be one of paired, anchored, head-only, unchanged/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.frames[0].before.sha256),
    /frames\[0\]\.before\.sha256/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].after.bytes = 0)),
    /frames\[0\]\.after\.bytes must be a positive integer/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].sheet.width = 1.5)),
    /frames\[0\]\.sheet\.width/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].diff.relativePath = "../escape.png")),
    /frames\[0\]\.diff\.relativePath must be a safe relative POSIX path/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].after.relativePath = "/tmp/after.png")),
    /safe relative POSIX path/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.frames[0].sheet),
    /frames\[0\]\.sheet is required for a paired frame/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.frames[1].before),
    /frames\[1\]\.before is required for a anchored frame/,
  );
  NodeAssert.match(
    invalidReason((draft) => delete draft.frames[2].after),
    /frames\[2\]\.after is required/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[3].metrics.changedPixels = 5)),
    /unchanged frame cannot have changed pixels/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].metrics.changedPixels = 0)),
    /paired frame must have changed pixels/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[1].frameId = draft.frames[0].frameId)),
    /is duplicated/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].frameId = "has a space")),
    /frameId must match/,
  );
  NodeAssert.match(
    invalidReason((draft) => (draft.frames[0].viewport.width = 0)),
    /viewport must have positive integer width and height/,
  );
});

NodeTest.test(
  "a head-only frame needs no before asset and an unchanged frame needs no sheet",
  () => {
    const manifest = makeManifest();
    NodeAssert.equal(manifest.frames[2].before, undefined);
    NodeAssert.equal(manifest.frames[3].sheet, undefined);
    NodeAssert.equal(validateManifest(manifest).ok, true);
  },
);

NodeTest.test("buildManifest refuses an invalid manifest with every reason", () => {
  NodeAssert.throws(
    () => makeManifest({ coverageLimits: [], frames: [] }),
    (error) => {
      NodeAssert.ok(error instanceof ManifestValidationError);
      NodeAssert.ok(error.errors.length >= 2);
      return true;
    },
  );
});

NodeTest.test("the bundle id is eight hex digits and ignores the generation time", () => {
  const first = makeManifest();
  const later = makeManifest({ generatedAt: "2027-01-01T00:00:00.000Z" });
  NodeAssert.match(first.bundleId, /^[0-9a-f]{8}$/);
  NodeAssert.equal(later.bundleId, first.bundleId);

  const changed = manifestInput();
  changed.frames[0].after.sha256 = hex("0");
  NodeAssert.notEqual(buildManifest(changed).bundleId, first.bundleId);

  const otherCamera = manifestInput();
  otherCamera.revisions.camera.dirty = true;
  NodeAssert.notEqual(buildManifest(otherCamera).bundleId, first.bundleId);
});

NodeTest.test("the bundle id does not depend on frame order", () => {
  const reversed = makeManifest({
    frames: [unchangedFrame(), headOnlyFrame(), anchoredFrame(), pairedFrame()],
  });
  NodeAssert.equal(reversed.bundleId, makeManifest().bundleId);
});

NodeTest.test("computeBundleId is the first eight hex digits of the canonical hash", () => {
  const inputs = { b: 2, a: 1 };
  const expected = computeBufferSha256(Buffer.from('{"a":1,"b":2}', "utf8")).slice(0, 8);
  NodeAssert.equal(computeBundleId(inputs), expected);
});

NodeTest.test("canonicalJson sorts keys, drops undefined and rejects non-finite numbers", () => {
  NodeAssert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] }, skipped: undefined }),
    '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
  );
  NodeAssert.equal(canonicalJson(null), "null");
  NodeAssert.equal(
    canonicalJson({ at: new Date("2026-03-17T19:12:28.000Z") }),
    '{"at":"2026-03-17T19:12:28.000Z"}',
  );
  NodeAssert.throws(() => canonicalJson({ ratio: Number.NaN }), TypeError);
  NodeAssert.throws(() => canonicalJson({ ratio: Number.POSITIVE_INFINITY }), TypeError);
});

NodeTest.test("computeManifestDigest is stable across key order and sensitive to content", () => {
  const manifest = makeManifest();
  const digest = computeManifestDigest(manifest);
  NodeAssert.match(digest, /^[0-9a-f]{64}$/);
  NodeAssert.equal(computeManifestDigest(JSON.parse(JSON.stringify(manifest))), digest);
  NodeAssert.equal(
    computeManifestDigest(Object.fromEntries(Object.entries(manifest).reverse())),
    digest,
  );
  const edited = structuredClone(manifest);
  edited.frames[0].title = "Another title";
  NodeAssert.notEqual(computeManifestDigest(edited), digest);
});

NodeTest.test(
  "serializeManifest writes canonical pretty JSON that round-trips to the same digest",
  () => {
    const manifest = makeManifest();
    const text = serializeManifest(manifest);
    NodeAssert.ok(text.endsWith("\n"));
    NodeAssert.equal(computeManifestDigest(JSON.parse(text)), computeManifestDigest(manifest));
    NodeAssert.ok(text.indexOf('"bundleId"') < text.indexOf('"coverageLimits"'));
    NodeAssert.ok(text.indexOf('"coverageLimits"') < text.indexOf('"frames"'));
  },
);

NodeTest.test("file and buffer hashes agree with a known SHA-256", async () => {
  const filePath = NodePath.join(scratchRoot, "hello.txt");
  NodeFS.writeFileSync(filePath, "hello");
  const known = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  NodeAssert.equal(await computeFileSha256(filePath), known);
  NodeAssert.equal(computeBufferSha256(Buffer.from("hello")), known);
  await NodeAssert.rejects(computeFileSha256(NodePath.join(scratchRoot, "missing.txt")), {
    code: "ENOENT",
  });
});

NodeTest.test("formatAttachAltKey truncates the bundle id to eight characters", () => {
  NodeAssert.equal(
    formatAttachAltKey("0123456789abcdef", "chatThreadLinks--dark", "sheet"),
    "pv:01234567:chatThreadLinks--dark:sheet",
  );
  NodeAssert.equal(formatAttachAltKey("abc", "frame", "diff"), "pv:abc:frame:diff");
});

NodeTest.test(
  "formatDeltaPercent shows two decimals and never rounds a real change to zero",
  () => {
    NodeAssert.equal(
      formatDeltaPercent({ changedPixels: 6240, diffRatio: 6240 / 5184000 }),
      "Δ 0.12%",
    );
    NodeAssert.equal(formatDeltaPercent({ changedPixels: 0, diffRatio: 0 }), "Δ 0.00%");
    NodeAssert.equal(formatDeltaPercent({ changedPixels: 1, diffRatio: 1 / 5184000 }), "Δ <0.01%");
    NodeAssert.equal(formatDeltaPercent(null), null);
  },
);

NodeTest.test("the PR block is bounded by markers that carry head, bundle and digest", () => {
  const manifest = makeManifest();
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  const digest = computeManifestDigest(manifest);
  NodeAssert.ok(
    block.startsWith(
      `<!-- jones-visual-evidence:begin head=${AFTER_SHA} bundle=${manifest.bundleId} digest=${digest} -->\n`,
    ),
  );
  NodeAssert.ok(block.endsWith("<!-- jones-visual-evidence:end -->\n"));
  NodeAssert.ok(
    block.includes(
      `**Captured** · \`aaaaaaa → bbbbbbb\` · \`tier1-web-vitest\` · [Full evidence & manifest](${COMMENT_URL})`,
    ),
  );
  NodeAssert.ok(
    block.includes(
      "> Coverage: Tier 1 renders the real AppRoot in headless Chromium against a fake environment. (+1 more in the evidence record)",
    ),
  );
});

NodeTest.test("each changed frame leads with its sheet and collapses the raw captures", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(
    block.includes("### Chat Thread \\& Link Chips · dark · 1440×900 · `paired` · Δ 0.12%"),
  );
  const sheetImage = `![${formatAttachAltKey(manifest.bundleId, "chatThreadLinks--dark", "sheet")}](${urls["frames/chatThreadLinks--dark/sheet.png"]})`;
  NodeAssert.ok(block.includes(sheetImage));
  NodeAssert.ok(
    block.indexOf(sheetImage) <
      block.indexOf("<details><summary>Raw Before / After / Diff captures</summary>"),
  );
  NodeAssert.ok(
    block.includes("| Before (aaaaaaa) | After (bbbbbbb) | Diff |\n| --- | --- | --- |\n"),
  );
  for (const kind of ["before", "after", "diff"]) {
    const image = `![${formatAttachAltKey(manifest.bundleId, "chatThreadLinks--dark", kind)}](${urls[`frames/chatThreadLinks--dark/${kind}.png`]})`;
    NodeAssert.ok(block.includes(image), `missing ${kind} image`);
  }
});

NodeTest.test("anchored and head-only frames say why there is no plain before and after", () => {
  const manifest = makeManifest();
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(block.includes("`anchored` · Δ 0.29%"));
  NodeAssert.ok(
    block.includes(
      "_Not present on base aaaaaaa; the before capture is the anchored view: Start Side Chat is not present on base._",
    ),
  );
  NodeAssert.ok(block.includes("### Side Chat Open · dark · 1440×900 · `head-only`\n"));
  NodeAssert.ok(
    block.includes(
      "_New on head; there is no base capture to compare: Side chat does not exist on base._",
    ),
  );
  NodeAssert.ok(block.includes("| After (bbbbbbb) |\n| --- |\n"));
});

NodeTest.test("unchanged frames are collapsed as a measured no-change section", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(block.includes("<details><summary>Unchanged frames (0 changed pixels)</summary>"));
  NodeAssert.ok(
    block.includes("Measured no visible change between base and head for these frames."),
  );
  NodeAssert.ok(block.includes("- Sidebar \\& Workspace Hierarchy · dark · 1440×900"));
  NodeAssert.ok(!block.includes("### Sidebar"));
  const alt = formatAttachAltKey(manifest.bundleId, "sidebarWorkspace--dark", "after");
  NodeAssert.ok(
    block.includes(
      `<img width="320" alt="${alt}" src="${urls["frames/sidebarWorkspace--dark/after.png"]}">`,
    ),
  );
});

NodeTest.test("a block with only unchanged frames says nothing visibly changed", () => {
  const manifest = makeManifest({ frames: [unchangedFrame()] });
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(block.includes("No visible change measured across 1 captured frame(s)."));
  NodeAssert.ok(!block.includes("###"));
});

NodeTest.test("a historical replay is labelled as such", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const historical = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
    historical: true,
  });
  NodeAssert.ok(historical.includes("**Captured (historical replay)** ·"));
  const live = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(!live.includes("historical replay"));
});

NodeTest.test("the PR block refuses a missing or unsafe hosted URL", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const withoutSheet = { ...urls };
  delete withoutSheet["frames/chatThreadLinks--dark/sheet.png"];
  NodeAssert.throws(
    () =>
      renderPrVisualsMarkdown({
        manifest,
        hostedUrlsByRelativePath: withoutSheet,
        commentUrl: COMMENT_URL,
      }),
    /Hosted URL for the chatThreadLinks--dark sheet/,
  );
  NodeAssert.throws(
    () =>
      renderPrVisualsMarkdown({
        manifest,
        hostedUrlsByRelativePath: {
          ...urls,
          "frames/chatThreadLinks--dark/sheet.png":
            'https://github.com/user-attachments/assets/x" onerror="y',
        },
        commentUrl: COMMENT_URL,
      }),
    TypeError,
  );
  NodeAssert.throws(
    () =>
      renderPrVisualsMarkdown({
        manifest,
        hostedUrlsByRelativePath: urls,
        commentUrl: "javascript:alert(1)",
      }),
    /commentUrl/,
  );
});

NodeTest.test("titles cannot break out of the Markdown or the marker comments", () => {
  const frame = pairedFrame();
  frame.title = "Evil --> <img src=x onerror=alert(1)> | `tick` [link](x)";
  const manifest = makeManifest({ frames: [frame] });
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(!/(?<!\\)<img src=x/.test(block));
  NodeAssert.ok(
    block.includes("Evil --\\> \\<img src=x onerror=alert(1)\\> \\| \\`tick\\` \\[link\\](x)"),
  );
  const marker = parseVisualsMarker(block);
  NodeAssert.equal(marker.closed, true);
});

NodeTest.test("the PR block parses with the publisher's verifier and leaks no local paths", () => {
  const manifest = makeManifest();
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  const marker = parseVisualsMarker(block);
  NodeAssert.equal(marker.head, AFTER_SHA);
  NodeAssert.equal(marker.bundle, manifest.bundleId);
  NodeAssert.equal(marker.digest, computeManifestDigest(manifest));
  NodeAssert.equal(marker.closed, true);
  NodeAssert.deepEqual(findLocalPathLeaks(block), []);
  NodeAssert.equal(findHostedUrls(block).length, 11);
  NodeAssert.ok(findHostedUrls(block).length >= manifest.frames.length);
});

NodeTest.test("the evidence comment opens with its record marker and full provenance", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const digest = computeManifestDigest(manifest);
  const comment = renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath: urls });
  NodeAssert.ok(
    comment.startsWith(
      `<!-- jones-visual-evidence-record head=${AFTER_SHA} bundle=${manifest.bundleId} digest=${digest} -->\n`,
    ),
  );
  for (const row of [
    `| Before (base) | \`${BEFORE_SHA}\` |`,
    `| After (head) | \`${AFTER_SHA}\` |`,
    `| Camera | \`${CAMERA_SHA}\` · source \`sha\` · overlay \`${hex("d").slice(0, 16)}\` |`,
    "| Mode and tier | `source-diff` · `tier1-web-vitest` |",
    "| Environment | `linux` `x64` · Chromium `141.0.7390.37` · DPR `2` |",
    `| Generated | \`${GENERATED_AT}\` |`,
    `| Bundle | \`${manifest.bundleId}\` |`,
    `| Manifest digest | \`${digest}\` |`,
  ]) {
    NodeAssert.ok(comment.includes(row), `missing row ${row}`);
  }
  NodeAssert.ok(
    comment.includes(
      "- Tier 1 renders the real AppRoot in headless Chromium against a fake environment.",
    ),
  );
  NodeAssert.ok(comment.includes("- Only the listed scenarios and themes were captured."));
  NodeAssert.ok(
    comment.includes("#### Chat Thread \\& Link Chips · dark · 1440×900 · `paired` · Δ 0.12%"),
  );
  NodeAssert.ok(
    comment.includes("- Metrics: changed pixels `6240` of `5184000`, bounds `10,20 to 300,90`"),
  );
  NodeAssert.ok(comment.includes(`[sheet](${urls["frames/chatThreadLinks--dark/sheet.png"]})`));
  NodeAssert.ok(!comment.includes("Superseded"));
});

NodeTest.test("a superseded evidence comment keeps its whole record under a banner", () => {
  const manifest = makeManifest();
  const urls = hostedUrls(manifest);
  const plain = renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath: urls });
  const superseded = renderEvidenceCommentMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    supersededByUrl: COMMENT_URL,
  });
  const lines = superseded.split("\n");
  NodeAssert.ok(lines[0].startsWith("<!-- jones-visual-evidence-record head="));
  NodeAssert.equal(lines[1], `> **Superseded** by ${COMMENT_URL}`);
  NodeAssert.ok(superseded.includes(plain.split("\n").slice(1).join("\n")));
  NodeAssert.ok(superseded.includes(urls["frames/chatThreadLinks--dark/sheet.png"]));
});

NodeTest.test("the manifest embedded in the evidence comment hashes to the marker digest", () => {
  const manifest = makeManifest();
  const comment = renderEvidenceCommentMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
  });
  const embedded = /```json\n([\s\S]*?)\n```/.exec(comment);
  NodeAssert.ok(embedded !== null);
  NodeAssert.equal(computeManifestDigest(JSON.parse(embedded[1])), computeManifestDigest(manifest));
});

NodeTest.test("the evidence comment tolerates assets that are not hosted yet", () => {
  const manifest = makeManifest();
  const comment = renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath: {} });
  NodeAssert.ok(comment.includes("sheet (not hosted)"));
  NodeAssert.deepEqual(findLocalPathLeaks(comment), []);
});

NodeTest.test("rendering refuses a manifest it cannot mark safely", () => {
  const manifest = structuredClone(makeManifest());
  manifest.revisions.after.sha = "not-a-sha";
  NodeAssert.throws(
    () =>
      renderPrVisualsMarkdown({ manifest, hostedUrlsByRelativePath: {}, commentUrl: COMMENT_URL }),
    /40-character revisions\.after\.sha/,
  );
  NodeAssert.throws(
    () => renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath: {} }),
    /40-character revisions\.after\.sha/,
  );
});

const VIDEO_URL = "https://github.com/user-attachments/assets/11111111-1111-4111-8111-111111111111";
const SECOND_VIDEO_URL =
  "https://github.com/user-attachments/assets/22222222-2222-4222-8222-222222222222";
const SINGLE_FRAME_ID = "threadDetailsSideChat--side-chat-open--dark";

function videoDescriptor(seed = "a", overrides = {}) {
  return {
    relativePath: `frames/${SINGLE_FRAME_ID}/clip.mp4`,
    sha256: hex(seed),
    bytes: 2_500_000,
    width: 1280,
    height: 720,
    mediaType: "video/mp4",
    codec: "h264",
    durationMs: 4200,
    side: "after",
    ...overrides,
  };
}

function singleFrame(overrides = {}) {
  return { ...headOnlyFrame(), anchorLabel: null, ...overrides };
}

function makeSingleRevisionManifest(overrides = {}) {
  return buildManifest(
    manifestInput({
      mode: "single-revision",
      tier: "tier3-preview",
      revisions: { after: { sha: AFTER_SHA } },
      frames: [singleFrame({ video: videoDescriptor("a") })],
      ...overrides,
    }),
  );
}

function singleRevisionReason(frame) {
  try {
    makeSingleRevisionManifest({ frames: [frame] });
  } catch (error) {
    NodeAssert.ok(error instanceof ManifestValidationError);
    return error.errors.join("\n");
  }
  throw new Error("expected the single-revision manifest to be rejected");
}

function invalidVideoReason(mutate) {
  const draft = structuredClone(makeManifest());
  draft.frames[0].video = videoDescriptor("a", {
    relativePath: `frames/${draft.frames[0].frameId}/clip.mp4`,
  });
  mutate(draft.frames[0]);
  const result = validateManifest(draft);
  NodeAssert.equal(result.ok, false);
  return result.errors.join("\n");
}

function invalidMetadataReason(patch) {
  const draft = structuredClone(makeSingleRevisionManifest());
  Object.assign(draft, patch);
  const result = validateManifest(draft);
  NodeAssert.equal(result.ok, false);
  return result.errors.join("\n");
}

function videoHostedUrls(manifest, extra = {}) {
  return {
    ...hostedUrls(manifest),
    [manifest.frames[0].video.relativePath]: VIDEO_URL,
    ...extra,
  };
}

NodeTest.test("video constants and the video alt key keep the attach key format", () => {
  NodeAssert.equal(
    formatVideoAltKey("0123456789abcdef", "chatThreadLinks--dark"),
    "pv:01234567:chatThreadLinks--dark:video",
  );
  NodeAssert.equal(formatVideoAltKey("abc", "frame"), formatAttachAltKey("abc", "frame", "video"));
  NodeAssert.deepEqual([...ASSET_KINDS], ["sheet", "before", "after", "diff"]);
  NodeAssert.equal(VIDEO_KEY_MARKER_PREFIX, "<!-- jones-visual-video");
  NodeAssert.equal(VIDEO_CARRIER_MARKER_PREFIX, "<!-- jones-visual-evidence-video-carrier");
});

NodeTest.test("a single-revision manifest may omit the base revision and the camera", () => {
  const omitted = makeSingleRevisionManifest({ frames: [singleFrame()] });
  NodeAssert.deepEqual(validateManifest(omitted), { ok: true, errors: [] });
  NodeAssert.equal(omitted.revisions.before, undefined);
  NodeAssert.equal(omitted.revisions.camera, undefined);
  NodeAssert.match(omitted.bundleId, /^[0-9a-f]{8}$/);

  const nulled = makeSingleRevisionManifest({
    revisions: { before: null, after: { sha: AFTER_SHA }, camera: null },
    frames: [singleFrame()],
  });
  NodeAssert.deepEqual(validateManifest(nulled), { ok: true, errors: [] });
  NodeAssert.equal(nulled.bundleId, omitted.bundleId);

  const reloaded = JSON.parse(serializeManifest(omitted));
  NodeAssert.deepEqual(validateManifest(reloaded), { ok: true, errors: [] });
  NodeAssert.equal(computeManifestDigest(reloaded), computeManifestDigest(omitted));
});

NodeTest.test("a source-diff manifest still requires its base revision", () => {
  const reason = (revisions) => {
    try {
      makeManifest({ revisions });
    } catch (error) {
      NodeAssert.ok(error instanceof ManifestValidationError);
      return error.errors.join("\n");
    }
    throw new Error("expected the source-diff manifest to be rejected");
  };
  NodeAssert.match(
    reason({ after: { sha: AFTER_SHA } }),
    /revisions\.before\.sha must be a 40-character/,
  );
  NodeAssert.match(
    reason({ before: null, after: { sha: AFTER_SHA } }),
    /revisions\.before\.sha must be a 40-character/,
  );
});

NodeTest.test("a single-revision manifest only accepts head-only after-and-sheet frames", () => {
  NodeAssert.match(
    singleRevisionReason(pairedFrame()),
    /frames\[0\]\.outcome must be head-only in a single-revision manifest/,
  );
  NodeAssert.match(
    singleRevisionReason(unchangedFrame()),
    /frames\[0\]\.outcome must be head-only in a single-revision manifest/,
  );
  NodeAssert.match(
    singleRevisionReason(singleFrame({ before: asset("frames/x/before.png", "1") })),
    /frames\[0\]\.before is not allowed in a single-revision manifest/,
  );
  NodeAssert.match(
    singleRevisionReason(singleFrame({ diff: asset("frames/x/diff.png", "3") })),
    /frames\[0\]\.diff is not allowed in a single-revision manifest/,
  );
  const withoutSheet = singleFrame();
  delete withoutSheet.sheet;
  NodeAssert.match(
    singleRevisionReason(withoutSheet),
    /frames\[0\]\.sheet is required for a head-only frame/,
  );
  const withoutAfter = singleFrame();
  delete withoutAfter.after;
  NodeAssert.match(singleRevisionReason(withoutAfter), /frames\[0\]\.after is required/);
});

NodeTest.test("a frame video validates every descriptor field", () => {
  const baseline = structuredClone(makeManifest());
  baseline.frames[0].video = videoDescriptor("a", {
    relativePath: `frames/${baseline.frames[0].frameId}/clip.mp4`,
  });
  NodeAssert.deepEqual(validateManifest(baseline), { ok: true, errors: [] });
  baseline.frames[0].video = null;
  NodeAssert.deepEqual(validateManifest(baseline), { ok: true, errors: [] });

  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video = "clip.mp4")),
    /frames\[0\]\.video must be a video descriptor object/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.relativePath = "../escape.mp4")),
    /frames\[0\]\.video\.relativePath must be a safe relative POSIX path/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.sha256 = "abc")),
    /frames\[0\]\.video\.sha256 must be 64 lowercase hex characters/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.bytes = 0)),
    /frames\[0\]\.video\.bytes must be a positive integer/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.width = 1.5)),
    /frames\[0\]\.video\.width must be a positive integer/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.height = -1)),
    /frames\[0\]\.video\.height must be a positive integer/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.mediaType = "video/webm")),
    /frames\[0\]\.video\.mediaType must be video\/mp4/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.codec = "vp9")),
    /frames\[0\]\.video\.codec must be h264/,
  );
  NodeAssert.match(
    invalidVideoReason((frame) => (frame.video.side = "middle")),
    /frames\[0\]\.video\.side must be one of before, after/,
  );
  for (const durationMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "4200"]) {
    NodeAssert.match(
      invalidVideoReason((frame) => (frame.video.durationMs = durationMs)),
      /frames\[0\]\.video\.durationMs must be a positive finite number/,
    );
  }
});

NodeTest.test("a frame video changes the bundle id but an absent or null video does not", () => {
  const withVideoFrame = (seed, overrides) => ({
    ...pairedFrame(),
    video: videoDescriptor(seed, {
      relativePath: `frames/${pairedFrame().frameId}/clip.mp4`,
      side: "before",
      ...overrides,
    }),
  });
  const rest = [anchoredFrame(), headOnlyFrame(), unchangedFrame()];
  const plain = makeManifest();
  const withVideo = makeManifest({ frames: [withVideoFrame("a"), ...rest] });
  NodeAssert.notEqual(withVideo.bundleId, plain.bundleId);
  NodeAssert.equal(
    makeManifest({ frames: [withVideoFrame("a"), ...rest] }).bundleId,
    withVideo.bundleId,
  );
  NodeAssert.notEqual(
    makeManifest({ frames: [withVideoFrame("b"), ...rest] }).bundleId,
    withVideo.bundleId,
  );
  NodeAssert.equal(
    makeManifest({ frames: [{ ...pairedFrame(), video: null }, ...rest] }).bundleId,
    plain.bundleId,
  );
  NodeAssert.equal(
    makeManifest({ frames: [{ ...pairedFrame(), video: undefined }, ...rest] }).bundleId,
    plain.bundleId,
  );
});

NodeTest.test("proofVerdict and importSource are validated, kept and covered by the digest", () => {
  const proofVerdict = {
    mode: "bug-proof",
    passed: true,
    scenario: "chat-link-chip",
    failsOnBase: true,
    passesOnHead: true,
    expectedAssertion: "The link chip is visible",
    detail: "Failed on base at step 3.",
  };
  const importSource = {
    producer: "tier3-preview-import",
    buildCorrespondence: "head build 1.2.3",
    receiptSha256: hex("c"),
    nativeFingerprint: { device: "iPhone 17" },
  };
  const manifest = makeSingleRevisionManifest({ proofVerdict, importSource });
  NodeAssert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
  NodeAssert.deepEqual(manifest.proofVerdict, proofVerdict);
  NodeAssert.deepEqual(manifest.importSource, importSource);
  const failedVerdict = { ...proofVerdict, passed: false };
  NodeAssert.notEqual(
    computeManifestDigest(
      makeSingleRevisionManifest({ proofVerdict: failedVerdict, importSource }),
    ),
    computeManifestDigest(manifest),
  );

  NodeAssert.equal("proofVerdict" in makeManifest(), false);
  NodeAssert.equal("importSource" in makeManifest(), false);
  const nulled = makeManifest({ proofVerdict: null, importSource: null });
  NodeAssert.equal("proofVerdict" in nulled, false);
  NodeAssert.equal("importSource" in nulled, false);

  const minimal = makeSingleRevisionManifest({
    proofVerdict: { mode: "diff", passed: false, scenario: "chat" },
    importSource: { producer: "tier4-native-import" },
  });
  NodeAssert.deepEqual(validateManifest(minimal), { ok: true, errors: [] });
});

NodeTest.test("validateManifest names each malformed proofVerdict and importSource field", () => {
  const verdict = { mode: "bug-proof", passed: true, scenario: "chat" };
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: "yes" }),
    /proofVerdict must be an object when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, mode: "other" } }),
    /proofVerdict\.mode must be one of diff, bug-proof/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, passed: "yes" } }),
    /proofVerdict\.passed must be a boolean/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, scenario: "" } }),
    /proofVerdict\.scenario must be a non-empty string/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, failsOnBase: "yes" } }),
    /proofVerdict\.failsOnBase must be a boolean when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, passesOnHead: 1 } }),
    /proofVerdict\.passesOnHead must be a boolean when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, expectedAssertion: 5 } }),
    /proofVerdict\.expectedAssertion must be a string when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ proofVerdict: { ...verdict, detail: {} } }),
    /proofVerdict\.detail must be a string when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ importSource: [] }),
    /importSource must be an object when present/,
  );
  NodeAssert.match(
    invalidMetadataReason({ importSource: { producer: "" } }),
    /importSource\.producer must be a non-empty string/,
  );
  NodeAssert.match(
    invalidMetadataReason({ importSource: { producer: "p", buildCorrespondence: 5 } }),
    /importSource\.buildCorrespondence must be a non-empty string or an object/,
  );
  NodeAssert.match(
    invalidMetadataReason({ importSource: { producer: "p", nativeFingerprint: "" } }),
    /importSource\.nativeFingerprint must be a non-empty string or an object/,
  );
  NodeAssert.match(
    invalidMetadataReason({ importSource: { producer: "p", receiptSha256: "xyz" } }),
    /importSource\.receiptSha256 must be 64 lowercase hex characters/,
  );
});

NodeTest.test("a single-revision PR block says where it was captured and shows no delta", () => {
  const manifest = makeSingleRevisionManifest({ frames: [singleFrame()] });
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(
    block.includes(
      `**Captured at \`bbbbbbb\`** · \`tier3-preview\` · [Full evidence & manifest](${COMMENT_URL})`,
    ),
  );
  NodeAssert.ok(!block.includes("→"));
  NodeAssert.ok(!block.includes("Δ"));
  NodeAssert.ok(!block.includes("`head-only`"));
  NodeAssert.ok(!block.includes("New on head"));
  NodeAssert.ok(!block.includes("Not present on base"));
  NodeAssert.ok(!block.includes("aaaaaaa"));
  NodeAssert.ok(block.includes("### Side Chat Open · dark · 1440×900\n"));
  NodeAssert.ok(block.includes("<details><summary>Raw capture</summary>"));
  NodeAssert.ok(block.includes("| Captured (bbbbbbb) |\n| --- |\n"));
  const marker = parseVisualsMarker(block);
  NodeAssert.equal(marker.closed, true);
  NodeAssert.equal(marker.head, AFTER_SHA);
  NodeAssert.equal(marker.digest, computeManifestDigest(manifest));
});

NodeTest.test("a legacy equal-SHA single-revision manifest renders as one capture too", () => {
  const manifest = makeManifest({
    mode: "single-revision",
    revisions: { before: { sha: AFTER_SHA }, after: { sha: AFTER_SHA } },
    frames: [headOnlyFrame()],
  });
  const urls = hostedUrls(manifest);
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(block.includes("**Captured at `bbbbbbb`** · `tier1-web-vitest` ·"));
  NodeAssert.ok(!block.includes("→"));
  NodeAssert.ok(!block.includes("New on head"));
  NodeAssert.ok(block.includes("_Side chat does not exist on base_"));

  const historical = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
    historical: true,
  });
  NodeAssert.ok(historical.includes("**Captured at `bbbbbbb` (historical replay)**"));

  const draft = structuredClone(makeManifest());
  delete draft.revisions.before;
  const noBase = renderPrVisualsMarkdown({
    manifest: draft,
    hostedUrlsByRelativePath: hostedUrls(draft),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(noBase.includes("**Captured at `bbbbbbb`**"));
  NodeAssert.ok(!noBase.includes("→"));
});

NodeTest.test("a hosted video is a bare URL line with a link, after the sheet", () => {
  const manifest = makeSingleRevisionManifest();
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: videoHostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  const lines = block.split("\n");
  const urlIndex = lines.indexOf(VIDEO_URL);
  NodeAssert.ok(urlIndex > 0, "the bare video URL must be a line of its own");
  NodeAssert.equal(lines[urlIndex - 1], "");
  NodeAssert.equal(lines[urlIndex + 1], "");
  NodeAssert.ok(lines.includes(`[Open the MP4 clip](${VIDEO_URL})`));
  NodeAssert.ok(block.includes("**Video** · after · 4.2s · 1280×720 · MP4"));
  NodeAssert.ok(!new RegExp(`!\\[[^\\]]*\\]\\(${VIDEO_URL}\\)`).test(block));

  const sheetImage = `![${formatAttachAltKey(manifest.bundleId, SINGLE_FRAME_ID, "sheet")}]`;
  NodeAssert.ok(block.indexOf(sheetImage) < block.indexOf(VIDEO_URL));
  NodeAssert.ok(block.indexOf(VIDEO_URL) < block.indexOf("<details><summary>Raw capture"));
  NodeAssert.ok(findHostedUrls(block).includes(VIDEO_URL));
  NodeAssert.deepEqual(findLocalPathLeaks(block), []);
  NodeAssert.equal(parseVisualsMarker(block).closed, true);
});

NodeTest.test("a video that is not hosted yet is left out of the PR block without failing", () => {
  const manifest = makeSingleRevisionManifest();
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(!block.includes("**Video**"));
  NodeAssert.ok(!block.includes("MP4"));
});

NodeTest.test("a video renders for changed and unchanged source-diff frames alike", () => {
  const paired = {
    ...pairedFrame(),
    video: videoDescriptor("a", {
      relativePath: `frames/${pairedFrame().frameId}/clip.mp4`,
      side: "before",
    }),
  };
  const unchanged = {
    ...unchangedFrame(),
    video: videoDescriptor("b", { relativePath: `frames/${unchangedFrame().frameId}/clip.mp4` }),
  };
  const manifest = makeManifest({ frames: [paired, unchanged] });
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: {
      ...hostedUrls(manifest),
      [paired.video.relativePath]: VIDEO_URL,
      [unchanged.video.relativePath]: SECOND_VIDEO_URL,
    },
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(block.includes("`paired` · Δ 0.12%"));
  NodeAssert.ok(block.includes("**Video** · before · 4.2s · 1280×720 · MP4"));
  NodeAssert.ok(block.split("\n").includes(VIDEO_URL));
  NodeAssert.ok(block.includes(`\n  ${SECOND_VIDEO_URL}\n`));
  NodeAssert.ok(block.indexOf(SECOND_VIDEO_URL) < block.indexOf("</details>\n<!-- jones-visual"));
  NodeAssert.ok(block.includes("→"));
});

NodeTest.test("the evidence comment keeps a keyed video reference that can be recovered", () => {
  const manifest = makeSingleRevisionManifest();
  const key = formatVideoAltKey(manifest.bundleId, SINGLE_FRAME_ID);
  const comment = renderEvidenceCommentMarkdown({
    manifest,
    hostedUrlsByRelativePath: videoHostedUrls(manifest),
  });
  NodeAssert.ok(comment.includes(`<!-- jones-visual-video asset=${key} url=${VIDEO_URL} -->`));
  NodeAssert.ok(
    comment.includes(
      `- Video: [after · 4.2s · 1280×720 · MP4](${VIDEO_URL}) <!-- jones-visual-video asset=${key}`,
    ),
  );
  NodeAssert.ok(
    !comment.split("\n").includes(VIDEO_URL),
    "the record must not embed a second player",
  );
  NodeAssert.ok(comment.includes(`video \`${hex("a").slice(0, 16)}\``));
  NodeAssert.equal(parseVideoReferences(comment).get(key), VIDEO_URL);

  const unhosted = renderEvidenceCommentMarkdown({
    manifest,
    hostedUrlsByRelativePath: hostedUrls(manifest),
  });
  NodeAssert.ok(unhosted.includes("- Video: after · 4.2s · 1280×720 · MP4 (not hosted)"));
  NodeAssert.equal(parseVideoReferences(unhosted).size, 0);
});

NodeTest.test("a single-revision evidence record names its capture and any import source", () => {
  const manifest = makeSingleRevisionManifest({
    importSource: {
      producer: "tier3-preview-import",
      buildCorrespondence: "head build 1.2.3",
      receiptSha256: hex("c"),
      nativeFingerprint: { device: "iPhone 17" },
    },
  });
  const comment = renderEvidenceCommentMarkdown({
    manifest,
    hostedUrlsByRelativePath: videoHostedUrls(manifest),
  });
  NodeAssert.ok(comment.includes(`| Captured at | \`${AFTER_SHA}\` |`));
  NodeAssert.ok(!comment.includes("| Before (base) |"));
  NodeAssert.ok(!comment.includes("| After (head) |"));
  NodeAssert.ok(comment.includes("| Camera | `not recorded` |"));
  NodeAssert.ok(comment.includes("| Mode and tier | `single-revision` · `tier3-preview` |"));
  NodeAssert.ok(
    comment.includes(
      `| Import source | producer \`tier3-preview-import\` · receipt \`${hex("c").slice(0, 16)}\` · build \`head build 1.2.3\` · native recorded |`,
    ),
  );
  NodeAssert.ok(!comment.includes("Δ"));
  NodeAssert.ok(!comment.includes("New on head"));
  const embedded = /```json\n([\s\S]*?)\n```/.exec(comment);
  NodeAssert.equal(computeManifestDigest(JSON.parse(embedded[1])), computeManifestDigest(manifest));
});

NodeTest.test("a proof verdict gets a one-line PR summary and a record section", () => {
  const manifest = makeSingleRevisionManifest({
    proofVerdict: {
      mode: "bug-proof",
      passed: true,
      scenario: "chat-link-chip",
      failsOnBase: true,
      passesOnHead: true,
      expectedAssertion: "The link chip is visible",
      detail: "Failed on base at step 3.",
    },
  });
  const urls = videoHostedUrls(manifest);
  const block = renderPrVisualsMarkdown({
    manifest,
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(
    block.includes(
      "**Bug proof verified: failed on base, passed on head** · scenario `chat-link-chip`",
    ),
  );
  NodeAssert.ok(block.indexOf("Bug proof verified") < block.indexOf("> Coverage:"));

  const comment = renderEvidenceCommentMarkdown({ manifest, hostedUrlsByRelativePath: urls });
  NodeAssert.ok(comment.includes("### Proof verdict"));
  NodeAssert.ok(comment.includes("- Expected assertion: The link chip is visible"));
  NodeAssert.ok(comment.includes("- Detail: Failed on base at step 3."));
  NodeAssert.ok(comment.indexOf("### Proof verdict") < comment.indexOf("### Frames"));

  const failed = renderPrVisualsMarkdown({
    manifest: makeSingleRevisionManifest({
      proofVerdict: {
        mode: "bug-proof",
        passed: false,
        scenario: "s",
        failsOnBase: false,
        passesOnHead: true,
      },
    }),
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(
    failed.includes("**Bug proof not verified: did not fail on base, passed on head**"),
  );
  const diffMode = renderPrVisualsMarkdown({
    manifest: makeSingleRevisionManifest({
      proofVerdict: { mode: "diff", passed: true, scenario: "s" },
    }),
    hostedUrlsByRelativePath: urls,
    commentUrl: COMMENT_URL,
  });
  NodeAssert.ok(diffMode.includes("**Diff proof verified** · scenario `s`"));

  const plain = makeManifest();
  NodeAssert.ok(
    !/proof/i.test(
      renderPrVisualsMarkdown({
        manifest: plain,
        hostedUrlsByRelativePath: hostedUrls(plain),
        commentUrl: COMMENT_URL,
      }),
    ),
  );
});

function sideFrame(frameId, overrides = {}) {
  return {
    frameId,
    scenarioId: "chatThreadLinks",
    baseFrameKey: "chatThreadLinks",
    title: "Chat Thread",
    theme: "dark",
    renderedTheme: "dark",
    viewport: { width: 1440, height: 900 },
    status: "captured",
    anchorLabel: null,
    relativePngPath: `frames/${frameId}.png`,
    ...overrides,
  };
}

function side(...frames) {
  return { frames };
}

NodeTest.test("captured frames on both sides pair for comparison in head order", () => {
  const pairs = pairSideResults({
    before: side(sideFrame("b"), sideFrame("a")),
    after: side(sideFrame("a"), sideFrame("b")),
  });
  NodeAssert.deepEqual(
    pairs.map((pair) => [pair.frameId, pair.kind]),
    [
      ["a", "pair"],
      ["b", "pair"],
    ],
  );
  NodeAssert.equal(pairs[0].beforeFrame.frameId, "a");
  NodeAssert.equal(pairs[0].afterFrame.frameId, "a");
  NodeAssert.equal(pairs[0].anchorLabel, null);
});

NodeTest.test("an anchored base frame pairs as anchored and keeps its label", () => {
  const [pair] = pairSideResults({
    before: side(sideFrame("a", { status: "anchored", anchorLabel: "No Start Side Chat on base" })),
    after: side(sideFrame("a")),
  });
  NodeAssert.equal(pair.kind, "anchored");
  NodeAssert.equal(pair.anchorLabel, "No Start Side Chat on base");
  NodeAssert.ok(pair.beforeFrame !== null);
});

NodeTest.test("a frame missing from the base is head-only with the base's reason", () => {
  const [pair] = pairSideResults({
    before: side(sideFrame("a", { status: "not_in_base", anchorLabel: "Side chat is new" })),
    after: side(sideFrame("a")),
  });
  NodeAssert.equal(pair.kind, "head-only");
  NodeAssert.equal(pair.beforeFrame, null);
  NodeAssert.equal(pair.anchorLabel, "Side chat is new");
});

NodeTest.test("a single-revision capture has no base, so every frame is head-only", () => {
  const pairs = pairSideResults({ before: null, after: side(sideFrame("a"), sideFrame("b")) });
  NodeAssert.deepEqual(
    pairs.map((pair) => pair.kind),
    ["head-only", "head-only"],
  );
  NodeAssert.match(pairs[0].anchorLabel, /Single revision capture/);
});

NodeTest.test("a head frame that did not capture is a hard error", () => {
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a")),
        after: side(sideFrame("a", { status: "failed" })),
      }),
    /head frame a has status failed/,
  );
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a")),
        after: side(sideFrame("a", { status: "anchored" })),
      }),
    /head frames must be captured/,
  );
});

NodeTest.test("a frame only one side produced is a hard error", () => {
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a"), sideFrame("gone")),
        after: side(sideFrame("a")),
      }),
    /head side result is missing frame gone/,
  );
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a")),
        after: side(sideFrame("a"), sideFrame("extra")),
      }),
    /base side result is missing frame extra/,
  );
});

NodeTest.test("a requested scenario and theme that captured nothing is a hard error", () => {
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a")),
        after: side(sideFrame("a")),
        scenarios: ["chatThreadLinks"],
        themes: ["dark", "light"],
      }),
    /produced no light frame for scenario chatThreadLinks/,
  );
});

NodeTest.test("viewport, theme and status mismatches are hard errors", () => {
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a", { viewport: { width: 1280, height: 800 } })),
        after: side(sideFrame("a")),
      }),
    /different viewports/,
  );
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a")),
        after: side(sideFrame("a", { renderedTheme: "light" })),
      }),
    /rendered light, not dark/,
  );
  NodeAssert.throws(
    () =>
      pairSideResults({
        before: side(sideFrame("a", { status: "weird" })),
        after: side(sideFrame("a")),
      }),
    /unexpected status weird/,
  );
});

const GIT_ENVIRONMENT = {
  ...process.env,
  GIT_AUTHOR_NAME: "PR Visuals Test",
  GIT_AUTHOR_EMAIL: "pr-visuals-test@example.invalid",
  GIT_COMMITTER_NAME: "PR Visuals Test",
  GIT_COMMITTER_EMAIL: "pr-visuals-test@example.invalid",
  GIT_AUTHOR_DATE: "2026-03-17T19:12:28Z",
  GIT_COMMITTER_DATE: "2026-03-17T19:12:28Z",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd, ...args) {
  return NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    env: GIT_ENVIRONMENT,
    encoding: "utf8",
  }).trim();
}

function writeFile(root, relativePath, content) {
  const target = NodePath.join(root, relativePath);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, content);
}

function readFile(root, relativePath) {
  return NodeFS.readFileSync(NodePath.join(root, relativePath), "utf8");
}

let fixture = null;

function gitFixture() {
  if (fixture !== null) return fixture;
  const repo = NodePath.join(scratchRoot, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFile(repo, "README.md", "base\n");
  writeFile(repo, "apps/web/src/jones/prVisuals/old.ts", "export const old = 1;\n");
  writeFile(repo, "apps/web/vite.visuals.config.ts", "export default { stale: true };\n");
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFile(repo, "README.md", "feature\n");
  writeFile(repo, "apps/web/src/Feature.tsx", "export const Feature = 1;\n");
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "feature");
  fixture = { repo, baseSha, featureSha: git(repo, "rev-parse", "HEAD") };
  return fixture;
}

NodeTest.test(
  "exportRevisionTree extracts the committed tree and leaves the checkout alone",
  async () => {
    const { repo, featureSha } = gitFixture();
    writeFile(repo, "README.md", "uncommitted edit\n");
    const destDir = NodePath.join(scratchRoot, "export-feature");
    const result = await exportRevisionTree({ repoDir: repo, sha: featureSha, destDir });
    NodeAssert.equal(result.method, "git-archive");
    NodeAssert.equal(readFile(destDir, "README.md"), "feature\n");
    NodeAssert.equal(readFile(destDir, "apps/web/src/Feature.tsx"), "export const Feature = 1;\n");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(destDir, ".git")), false);
    NodeAssert.equal(readFile(repo, "README.md"), "uncommitted edit\n");
    const worktrees = git(repo, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    NodeAssert.equal(worktrees.length, 1);
    git(repo, "checkout", "-q", "--", "README.md");
  },
);

NodeTest.test(
  "exportRevisionTree refuses a non-empty destination and a non-SHA revision",
  async () => {
    const { repo, featureSha } = gitFixture();
    const destDir = NodePath.join(scratchRoot, "export-occupied");
    writeFile(destDir, "keep.txt", "occupied\n");
    await NodeAssert.rejects(
      exportRevisionTree({ repoDir: repo, sha: featureSha, destDir }),
      /is not empty/,
    );
    await NodeAssert.rejects(
      exportRevisionTree({
        repoDir: repo,
        sha: "HEAD",
        destDir: NodePath.join(scratchRoot, "export-ref"),
      }),
      /40-character/,
    );
  },
);

NodeTest.test(
  "exportRevisionTree reports a missing commit, or copies the working tree when allowed",
  async () => {
    const { repo } = gitFixture();
    const missing = "0".repeat(40);
    await NodeAssert.rejects(
      exportRevisionTree({
        repoDir: repo,
        sha: missing,
        destDir: NodePath.join(scratchRoot, "export-missing"),
      }),
      /is not available/,
    );
    writeFile(repo, "apps/web/src/Untracked.tsx", "export const Untracked = 1;\n");
    const destDir = NodePath.join(scratchRoot, "export-working-tree");
    const result = await exportRevisionTree({
      repoDir: repo,
      sha: missing,
      destDir,
      workingTreeFallback: true,
    });
    NodeFS.rmSync(NodePath.join(repo, "apps/web/src/Untracked.tsx"));
    NodeAssert.equal(result.method, "working-tree");
    NodeAssert.equal(
      readFile(destDir, "apps/web/src/Untracked.tsx"),
      "export const Untracked = 1;\n",
    );
    NodeAssert.equal(readFile(destDir, "README.md"), "feature\n");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(destDir, ".git")), false);
  },
);

NodeTest.test(
  "resolveMergeBaseAndHead returns exact SHAs for refs, defaults and explicit commits",
  async () => {
    const { repo, baseSha, featureSha } = gitFixture();
    const byRef = await resolveMergeBaseAndHead({
      cwd: repo,
      baseRef: "main",
      afterSha: "feature",
    });
    NodeAssert.deepEqual(byRef, { beforeSha: baseSha, afterSha: featureSha, baseRef: "main" });

    const byDefault = await resolveMergeBaseAndHead({ cwd: repo });
    NodeAssert.deepEqual(byDefault, { beforeSha: baseSha, afterSha: featureSha, baseRef: "main" });

    const explicit = await resolveMergeBaseAndHead({
      cwd: repo,
      beforeSha: baseSha,
      afterSha: featureSha,
    });
    NodeAssert.deepEqual(explicit, { beforeSha: baseSha, afterSha: featureSha, baseRef: null });
  },
);

NodeTest.test("resolveMergeBaseAndHead rejects option-like and unknown revisions", async () => {
  const { repo } = gitFixture();
  await NodeAssert.rejects(
    resolveMergeBaseAndHead({ cwd: repo, afterSha: "--upload-pack=evil" }),
    /not a usable git revision/,
  );
  await NodeAssert.rejects(
    resolveMergeBaseAndHead({ cwd: repo, baseRef: "no-such-branch" }),
    /Could not resolve a base revision/,
  );
});

NodeTest.test("listChangedFiles lists the paths that differ between two commits", async () => {
  const { repo, baseSha, featureSha } = gitFixture();
  NodeAssert.deepEqual(
    await listChangedFiles({ cwd: repo, beforeSha: baseSha, afterSha: featureSha }),
    ["README.md", "apps/web/src/Feature.tsx"],
  );
  NodeAssert.deepEqual(
    await listChangedFiles({ cwd: repo, beforeSha: featureSha, afterSha: featureSha }),
    [],
  );
});

function makeCameraSource(name) {
  const camera = NodePath.join(scratchRoot, name);
  writeFile(camera, "apps/web/vite.visuals.config.ts", "export default { camera: true };\n");
  writeFile(camera, "apps/web/src/jones/prVisuals/runner.visual.tsx", "export const runner = 1;\n");
  writeFile(camera, "apps/web/src/jones/prVisuals/scenes/index.ts", "export const scenes = {};\n");
  writeFile(camera, "apps/web/src/jones/prVisuals/kit/mountApp.tsx", "export const mount = 1;\n");
  writeFile(camera, "apps/web/src/jones/prVisuals/node_modules/ignored.js", "ignored\n");
  writeFile(camera, "apps/web/src/jones/prVisuals/.DS_Store", "ignored\n");
  return camera;
}

NodeTest.test(
  "the camera overlay is exactly the vite visuals config and the prVisuals directory",
  () => {
    NodeAssert.deepEqual(
      [...CAMERA_OVERLAY_PATHS],
      ["apps/web/vite.visuals.config.ts", "apps/web/src/jones/prVisuals"],
    );
  },
);

NodeTest.test(
  "overlayCameraFiles replaces only the camera paths and hashes what it copied",
  async () => {
    const { repo, baseSha } = gitFixture();
    const camera = makeCameraSource("camera-source");
    const first = NodePath.join(scratchRoot, "overlay-first");
    const second = NodePath.join(scratchRoot, "overlay-second");
    await exportRevisionTree({ repoDir: repo, sha: baseSha, destDir: first });
    await exportRevisionTree({ repoDir: repo, sha: baseSha, destDir: second });

    const overlay = await overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: first });
    NodeAssert.equal(
      readFile(first, "apps/web/vite.visuals.config.ts"),
      "export default { camera: true };\n",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(first, "apps/web/src/jones/prVisuals/old.ts")),
      false,
    );
    NodeAssert.equal(
      readFile(first, "apps/web/src/jones/prVisuals/runner.visual.tsx"),
      "export const runner = 1;\n",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(first, "apps/web/src/jones/prVisuals/node_modules")),
      false,
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(first, "apps/web/src/jones/prVisuals/.DS_Store")),
      false,
    );
    NodeAssert.equal(readFile(first, "README.md"), "base\n");
    NodeAssert.deepEqual(
      overlay.files.map((file) => file.path).toSorted(),
      [
        "apps/web/src/jones/prVisuals/kit/mountApp.tsx",
        "apps/web/src/jones/prVisuals/runner.visual.tsx",
        "apps/web/src/jones/prVisuals/scenes/index.ts",
        "apps/web/vite.visuals.config.ts",
      ].toSorted(),
    );
    for (const file of overlay.files) {
      NodeAssert.equal(file.sha256, await computeFileSha256(NodePath.join(first, file.path)));
    }
    NodeAssert.match(overlay.overlayFilesSha256, /^[0-9a-f]{64}$/);

    const again = await overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: second });
    NodeAssert.equal(again.overlayFilesSha256, overlay.overlayFilesSha256);

    writeFile(camera, "apps/web/vite.visuals.config.ts", "export default { camera: 'changed' };\n");
    const changed = await overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: second });
    NodeAssert.notEqual(changed.overlayFilesSha256, overlay.overlayFilesSha256);
  },
);

NodeTest.test("overlayCameraFiles fails when a camera file is missing", async () => {
  const camera = NodePath.join(scratchRoot, "camera-incomplete");
  writeFile(camera, "apps/web/src/jones/prVisuals/runner.visual.tsx", "export const runner = 1;\n");
  const target = NodePath.join(scratchRoot, "overlay-target-incomplete");
  NodeFS.mkdirSync(target);
  await NodeAssert.rejects(
    overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: target }),
    /apps\/web\/vite\.visuals\.config\.ts is missing from/,
  );
});

NodeTest.test(
  "overlayCameraFiles refuses to write through a symlink in the target tree",
  async () => {
    const camera = makeCameraSource("camera-symlink-target");
    const target = NodePath.join(scratchRoot, "overlay-target-symlink");
    const outside = NodePath.join(scratchRoot, "overlay-outside");
    NodeFS.mkdirSync(NodePath.join(target, "apps/web/src"), { recursive: true });
    NodeFS.mkdirSync(outside);
    NodeFS.symlinkSync(outside, NodePath.join(target, "apps/web/src/jones"));
    await NodeAssert.rejects(
      overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: target }),
      /is a symlink/,
    );
    NodeAssert.deepEqual(NodeFS.readdirSync(outside), []);
  },
);

NodeTest.test("overlayCameraFiles refuses a symlink inside the camera source", async () => {
  const camera = makeCameraSource("camera-symlink-source");
  NodeFS.symlinkSync(
    "runner.visual.tsx",
    NodePath.join(camera, "apps/web/src/jones/prVisuals/leak.ts"),
  );
  const target = NodePath.join(scratchRoot, "overlay-target-source-symlink");
  NodeFS.mkdirSync(target);
  await NodeAssert.rejects(
    overlayCameraFiles({ cameraSourceDir: camera, targetTreeDir: target }),
    /refuses the symlink/,
  );
});
