import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import pngjs from "pngjs";

import {
  FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX,
  MAX_COMPARE_HTML_BYTES,
  NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX,
  assertNoViewportHeightUnits,
  buildCompareHtml,
  renderCompareHtml,
} from "./compare-html.mjs";
import {
  ManifestValidationError,
  buildManifest,
  computeBufferSha256,
  computeManifestDigest,
} from "./manifest.mjs";

const { PNG } = pngjs;

const BEFORE_SHA = "a".repeat(40);
const AFTER_SHA = "b".repeat(40);
const CAMERA_SHA = "c".repeat(40);
const GENERATED_AT = "2026-03-17T19:12:28.000Z";
const DATA_URI_PREFIX = "data:image/png;base64,";
const ZERO_WIDTH_SPACE = "​";

const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-visuals-compare-test-"));
NodeTest.after(() => {
  NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
});

function makePngBuffer(width, height, seed) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x * 7 + seed) % 256;
      png.data[offset + 1] = (y * 11 + seed * 3) % 256;
      png.data[offset + 2] = ((x + y) * 5 + seed * 5) % 256;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function buildBundle(
  name,
  { rawBytes, sheetBytes, pairedTitle, coverageLimits, anchorLabel } = {},
) {
  const root = NodePath.join(scratchRoot, name);
  const bundleDir = NodePath.join(root, "bundle");
  const files = new Map();

  function asset(relativePath, width, height, seed, bytesOverride) {
    const buffer = makePngBuffer(width, height, seed);
    const target = NodePath.join(bundleDir, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, buffer);
    files.set(relativePath, buffer);
    return {
      relativePath,
      sha256: computeBufferSha256(buffer),
      bytes: bytesOverride ?? buffer.length,
      width,
      height,
    };
  }

  const pairedId = "chatThreadLinks--dark";
  const headOnlyId = "sideChat--dark";
  const unchangedId = "sidebar--dark";
  const viewport = { width: 1440, height: 900 };
  const frames = [
    {
      frameId: pairedId,
      title: pairedTitle ?? "Chat Thread & Link Chips",
      theme: "dark",
      viewport,
      outcome: "paired",
      anchorLabel: anchorLabel ?? null,
      metrics: {
        changedPixels: 6,
        totalPixels: 2560,
        diffRatio: 6 / 2560,
        dimensionsChanged: false,
        bounds: { minX: 1, minY: 2, maxX: 4, maxY: 5 },
      },
      before: asset(`frames/${pairedId}/before.png`, 64, 40, 1, rawBytes),
      after: asset(`frames/${pairedId}/after.png`, 64, 40, 2, rawBytes),
      diff: asset(`frames/${pairedId}/diff.png`, 64, 40, 3, rawBytes),
      sheet: asset(`frames/${pairedId}/sheet.png`, 120, 60, 4, sheetBytes),
    },
    {
      frameId: headOnlyId,
      title: "Side Chat Open",
      theme: "dark",
      viewport,
      outcome: "head-only",
      anchorLabel: "Side chat does not exist on base",
      metrics: null,
      after: asset(`frames/${headOnlyId}/after.png`, 64, 40, 5, rawBytes),
      sheet: asset(`frames/${headOnlyId}/sheet.png`, 100, 50, 6, sheetBytes),
    },
    {
      frameId: unchangedId,
      title: "Sidebar",
      theme: "dark",
      viewport,
      outcome: "unchanged",
      anchorLabel: null,
      metrics: {
        changedPixels: 0,
        totalPixels: 2560,
        diffRatio: 0,
        dimensionsChanged: false,
        bounds: null,
      },
      before: asset(`frames/${unchangedId}/before.png`, 64, 40, 7, rawBytes),
      after: asset(`frames/${unchangedId}/after.png`, 64, 40, 7, rawBytes),
    },
  ];

  const manifest = buildManifest({
    mode: "source-diff",
    tier: "tier1-web-vitest",
    revisions: {
      before: { sha: BEFORE_SHA },
      after: { sha: AFTER_SHA },
      camera: { sha: CAMERA_SHA, source: "sha", overlayFilesSha256: "d".repeat(64), dirty: false },
    },
    environment: { os: "linux", arch: "x64", chromiumVersion: "141.0.7390.37", dpr: 2 },
    coverageLimits: coverageLimits ?? [
      "Tier 1 renders the real AppRoot against a fake environment.",
    ],
    frames,
    generatedAt: GENERATED_AT,
  });
  return {
    bundleDir,
    manifest,
    files,
    outPath: NodePath.join(root, "out", "nested", "compare.html"),
  };
}

function readPageData(html) {
  const match = /<script type="application\/json" id="pv-data">([\s\S]*?)<\/script>/.exec(html);
  NodeAssert.ok(match !== null, "the page has an embedded pv-data block");
  return JSON.parse(match[1]);
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

NodeTest.test("the size budget is twenty MiB, under the html_render cap", () => {
  NodeAssert.equal(MAX_COMPARE_HTML_BYTES, 20 * 1024 * 1024);
});

NodeTest.test(
  "a compare page inlines every raw capture and starts as a standalone document",
  async () => {
    const { bundleDir, manifest, files, outPath } = buildBundle("frames-mode");
    const result = await buildCompareHtml({ manifest, bundleDir, outPath });
    const html = NodeFS.readFileSync(outPath, "utf8");

    NodeAssert.equal(result.path, outPath);
    NodeAssert.equal(result.mode, "frames");
    NodeAssert.deepEqual(result.notes, []);
    NodeAssert.equal(result.bytes, Buffer.byteLength(html, "utf8"));
    NodeAssert.ok(result.bytes < MAX_COMPARE_HTML_BYTES);

    NodeAssert.ok(html.startsWith("<!doctype html>\n"));
    NodeAssert.ok(html.includes("<title>PR visual comparison aaaaaaa to bbbbbbb</title>"));
    NodeAssert.ok(html.includes("color-scheme:light dark"));
    NodeAssert.equal(countOccurrences(html, "<script"), 2);
    NodeAssert.equal(countOccurrences(html, "</script>"), 2);
    assertNoViewportHeightUnits(html);

    const data = readPageData(html);
    NodeAssert.equal(data.mode, "frames");
    NodeAssert.equal(data.bundleId, manifest.bundleId);
    NodeAssert.deepEqual(data.notes, []);

    const [paired, headOnly, unchanged] = manifest.frames;
    const keys = Object.keys(data.images);
    NodeAssert.deepEqual(
      keys.toSorted(),
      [
        paired.before.sha256,
        paired.after.sha256,
        paired.diff.sha256,
        headOnly.after.sha256,
        unchanged.before.sha256,
      ].toSorted(),
    );
    NodeAssert.equal(unchanged.before.sha256, unchanged.after.sha256);
    NodeAssert.equal(
      data.images[paired.after.sha256],
      `${DATA_URI_PREFIX}${files.get(paired.after.relativePath).toString("base64")}`,
    );
    NodeAssert.equal(data.images[paired.sheet.sha256], undefined);
    NodeAssert.equal(data.images[headOnly.sheet.sha256], undefined);
  },
);

NodeTest.test("each frame carries its own images, delta and css width", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("frame-data");
  await buildCompareHtml({ manifest, bundleDir, outPath });
  const data = readPageData(NodeFS.readFileSync(outPath, "utf8"));
  const [paired, headOnly, unchanged] = manifest.frames;

  NodeAssert.equal(data.frames.length, 3);
  NodeAssert.deepEqual(data.frames[0], {
    frameId: paired.frameId,
    title: "Chat Thread & Link Chips",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    outcome: "paired",
    anchorLabel: null,
    delta: "Δ 0.23%",
    metrics: paired.metrics,
    cssWidth: 32,
    images: {
      before: paired.before.sha256,
      after: paired.after.sha256,
      diff: paired.diff.sha256,
      sheet: null,
    },
  });
  NodeAssert.equal(data.frames[1].outcome, "head-only");
  NodeAssert.equal(data.frames[1].delta, null);
  NodeAssert.equal(data.frames[1].metrics, null);
  NodeAssert.equal(data.frames[1].anchorLabel, "Side chat does not exist on base");
  NodeAssert.equal(data.frames[1].images.before, null);
  NodeAssert.equal(data.frames[1].images.diff, null);
  NodeAssert.equal(data.frames[1].images.after, headOnly.after.sha256);
  NodeAssert.equal(data.frames[2].delta, "Δ 0.00%");
  NodeAssert.equal(data.frames[2].images.before, unchanged.before.sha256);
  NodeAssert.equal(data.frames[2].images.after, unchanged.after.sha256);
});

NodeTest.test("the page records provenance, coverage limits and the manifest digest", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("provenance", {
    coverageLimits: ["First limit.", "Second limit."],
  });
  await buildCompareHtml({ manifest, bundleDir, outPath });
  const data = readPageData(NodeFS.readFileSync(outPath, "utf8"));
  NodeAssert.deepEqual(data.provenance, {
    before7: "aaaaaaa",
    after7: "bbbbbbb",
    tier: "tier1-web-vitest",
    camera: "ccccccc",
    digest: computeManifestDigest(manifest).slice(0, 12),
    environment: manifest.environment,
  });
  NodeAssert.deepEqual(data.coverageLimits, ["First limit.", "Second limit."]);
});

NodeTest.test("an uncommitted camera is flagged and a missing one is labelled unrecorded", () => {
  const { manifest } = buildBundle("camera-labels");
  const dirty = structuredClone(manifest);
  dirty.revisions.camera.dirty = true;
  const dirtyHtml = renderCompareHtml({ manifest: dirty, images: {}, mode: "frames" });
  NodeAssert.equal(readPageData(dirtyHtml).provenance.camera, "ccccccc+dirty");

  const unrecorded = structuredClone(manifest);
  delete unrecorded.revisions.camera;
  NodeAssert.equal(
    readPageData(renderCompareHtml({ manifest: unrecorded, images: {}, mode: "frames" })).provenance
      .camera,
    "unrecorded",
  );
});

NodeTest.test("oversized raw captures fall back to the composed sheets and say so", async () => {
  const { bundleDir, manifest, files, outPath } = buildBundle("sheets-fallback", {
    rawBytes: 12_000_000,
  });
  const result = await buildCompareHtml({ manifest, bundleDir, outPath });
  NodeAssert.equal(result.mode, "sheets");
  NodeAssert.equal(result.notes.length, 1);
  NodeAssert.match(
    result.notes[0],
    /raw captures were left out of this page to stay within the size budget/,
  );
  NodeAssert.ok(result.bytes < MAX_COMPARE_HTML_BYTES);

  const data = readPageData(NodeFS.readFileSync(outPath, "utf8"));
  const [paired, headOnly, unchanged] = manifest.frames;
  NodeAssert.equal(data.mode, "sheets");
  NodeAssert.deepEqual(data.notes, result.notes);
  NodeAssert.deepEqual(
    Object.keys(data.images).toSorted(),
    [paired.sheet.sha256, headOnly.sheet.sha256].toSorted(),
  );
  NodeAssert.equal(
    data.images[headOnly.sheet.sha256],
    `${DATA_URI_PREFIX}${files.get(headOnly.sheet.relativePath).toString("base64")}`,
  );
  NodeAssert.deepEqual(data.frames[0].images, {
    before: null,
    after: null,
    diff: null,
    sheet: paired.sheet.sha256,
  });
  NodeAssert.equal(data.frames[0].cssWidth, 120);
  NodeAssert.equal(data.frames[1].cssWidth, 100);
  NodeAssert.deepEqual(data.frames[2].images, {
    before: null,
    after: null,
    diff: null,
    sheet: null,
  });
  NodeAssert.ok(unchanged.sheet === undefined);
});

NodeTest.test("a page that cannot fit even the sheets is refused", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("sheets-too-large", {
    rawBytes: 12_000_000,
    sheetBytes: 16_000_000,
  });
  await NodeAssert.rejects(
    buildCompareHtml({ manifest, bundleDir, outPath }),
    /Even the composed sheets exceed the comparison page size budget/,
  );
  NodeAssert.equal(NodeFS.existsSync(outPath), false);
});

NodeTest.test("a capture that no longer matches its manifest hash is refused", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("hash-mismatch");
  const target = NodePath.join(bundleDir, manifest.frames[0].after.relativePath);
  NodeFS.writeFileSync(target, makePngBuffer(64, 40, 99));
  await NodeAssert.rejects(
    buildCompareHtml({ manifest, bundleDir, outPath }),
    /frames\/chatThreadLinks--dark\/after\.png does not match its manifest SHA-256/,
  );
  NodeAssert.equal(NodeFS.existsSync(outPath), false);
});

NodeTest.test(
  "a missing capture file is reported instead of producing a partial page",
  async () => {
    const { bundleDir, manifest, outPath } = buildBundle("missing-file");
    NodeFS.rmSync(NodePath.join(bundleDir, manifest.frames[0].diff.relativePath));
    await NodeAssert.rejects(buildCompareHtml({ manifest, bundleDir, outPath }), {
      code: "ENOENT",
    });
    NodeAssert.equal(NodeFS.existsSync(outPath), false);
  },
);

NodeTest.test("an invalid manifest is refused with every validation error", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("invalid-manifest");
  const broken = structuredClone(manifest);
  broken.coverageLimits = [];
  broken.schema = "other/v1";
  await NodeAssert.rejects(buildCompareHtml({ manifest: broken, bundleDir, outPath }), (error) => {
    NodeAssert.ok(error instanceof ManifestValidationError);
    NodeAssert.ok(error.errors.length >= 2);
    return true;
  });
  NodeAssert.equal(NodeFS.existsSync(outPath), false);
});

NodeTest.test(
  "viewport height units in manifest text are neutralized instead of failing the build",
  async () => {
    const { bundleDir, manifest, outPath } = buildBundle("neutralize", {
      pairedTitle: "Layout 100vh and 50dvh panel",
      coverageLimits: ["Uses calc(100svh - 4px) and 12.5lvh sizing.", "A normal limit."],
      anchorLabel: "Anchored at 80vmax",
    });
    await buildCompareHtml({ manifest, bundleDir, outPath });
    const html = NodeFS.readFileSync(outPath, "utf8");
    assertNoViewportHeightUnits(html);
    for (const unit of ["100vh", "50dvh", "100svh", "12.5lvh", "80vmax"]) {
      NodeAssert.ok(!html.includes(unit), `${unit} must not appear verbatim`);
    }
    const data = readPageData(html);
    NodeAssert.ok(data.frames[0].title.includes(ZERO_WIDTH_SPACE));
    NodeAssert.equal(
      data.frames[0].title.replaceAll(ZERO_WIDTH_SPACE, ""),
      "Layout 100vh and 50dvh panel",
    );
    NodeAssert.equal(
      data.coverageLimits[0].replaceAll(ZERO_WIDTH_SPACE, ""),
      "Uses calc(100svh - 4px) and 12.5lvh sizing.",
    );
    NodeAssert.equal(data.coverageLimits[1], "A normal limit.");
    NodeAssert.equal(
      data.frames[0].anchorLabel.replaceAll(ZERO_WIDTH_SPACE, ""),
      "Anchored at 80vmax",
    );
  },
);

NodeTest.test("manifest text cannot break out of the embedded data block", async () => {
  const hostile = '</script><script>alert("x")</script> <!-- &    ';
  const { bundleDir, manifest, outPath } = buildBundle("hostile", {
    pairedTitle: hostile,
    coverageLimits: [hostile],
  });
  await buildCompareHtml({ manifest, bundleDir, outPath });
  const html = NodeFS.readFileSync(outPath, "utf8");
  NodeAssert.equal(countOccurrences(html, "<script"), 2);
  NodeAssert.equal(countOccurrences(html, "</script>"), 2);
  NodeAssert.ok(!html.includes('alert("x")</script>'));
  NodeAssert.ok(!html.includes(" "));
  NodeAssert.ok(!html.includes(" "));
  const data = readPageData(html);
  NodeAssert.equal(data.frames[0].title, hostile);
  NodeAssert.deepEqual(data.coverageLimits, [hostile]);
});

NodeTest.test("the page title is built from short SHAs only", () => {
  const { manifest } = buildBundle("title-only");
  const html = renderCompareHtml({ manifest, images: {}, mode: "frames" });
  NodeAssert.equal(countOccurrences(html, "<title>"), 1);
  NodeAssert.ok(html.includes("<title>PR visual comparison aaaaaaa to bbbbbbb</title>"));
});

NodeTest.test("renderCompareHtml is a pure function of its inputs", () => {
  const { manifest } = buildBundle("pure");
  const images = { [manifest.frames[0].after.sha256]: `${DATA_URI_PREFIX}AAAA` };
  const first = renderCompareHtml({ manifest, images, mode: "frames", notes: ["note"] });
  const second = renderCompareHtml({ manifest, images, mode: "frames", notes: ["note"] });
  NodeAssert.equal(first, second);
  NodeAssert.deepEqual(readPageData(first).notes, ["note"]);
  NodeAssert.equal(
    readPageData(first).images[manifest.frames[0].after.sha256],
    `${DATA_URI_PREFIX}AAAA`,
  );
  NodeAssert.ok(first.endsWith("</html>\n"));
});

NodeTest.test(
  "buildCompareHtml creates missing output directories and overwrites an old page",
  async () => {
    const { bundleDir, manifest, outPath } = buildBundle("overwrite");
    NodeAssert.equal(NodeFS.existsSync(NodePath.dirname(outPath)), false);
    const first = await buildCompareHtml({ manifest, bundleDir, outPath });
    NodeFS.writeFileSync(outPath, "stale");
    const second = await buildCompareHtml({ manifest, bundleDir, outPath });
    NodeAssert.equal(second.bytes, first.bytes);
    NodeAssert.equal(NodeFS.readFileSync(outPath, "utf8").length > 100, true);
    NodeAssert.equal(NodeFS.statSync(outPath).size, second.bytes);
  },
);

NodeTest.test(
  "assertNoViewportHeightUnits rejects every viewport-height form html_render refuses",
  () => {
    const rejected = [
      '<div style="height:100vh"></div>',
      "<style>.a{min-height:50dvh}</style>",
      "<style>.a{height:80vmax}</style>",
      "<style>.a{height:calc(100svh - 20px)}</style>",
      "<style>.a{height:12.5lvh}</style>",
      "<style>.a{height:10vb}</style>",
      "<style>.a{height:calc(2 * svh)}</style>",
      "<style>.a{height:100VH}</style>",
    ];
    for (const html of rejected) {
      NodeAssert.throws(
        () => assertNoViewportHeightUnits(html),
        /uses a viewport height unit/,
        `expected ${html} to be rejected`,
      );
    }
    NodeAssert.throws(
      () => assertNoViewportHeightUnits("<style>.a{height:100vh}</style>"),
      /\(100vh\)/,
    );
  },
);

NodeTest.test(
  "assertNoViewportHeightUnits allows width units, percentages and lookalike text",
  () => {
    const allowed = [
      "<style>.a{width:100vw;height:50%}</style>",
      "<style>.a{width:clamp(320px, 50vw, 960px)}</style>",
      "<style>.a{height:10vmin;width:10vmin}</style>",
      "<style>:root{--vh-offset:4px;--svh:1px;height:var(--vh-offset)}</style>",
      "<p>Both vehicles and shoulders are fine.</p>",
      "<p>Version 5 had 100 vhs tapes.</p>",
    ];
    for (const html of allowed) {
      assertNoViewportHeightUnits(html);
    }
  },
);

NodeTest.test(
  "assertNoViewportHeightUnits ignores base64 image data that happens to spell a unit",
  () => {
    assertNoViewportHeightUnits(`<img src="${DATA_URI_PREFIX}AAAA+vh/BBBB100vh/CCCCsvh+DDDD==">`);
    assertNoViewportHeightUnits(`<img src="data:image/jpeg;base64,xx100dvhyy+vmax/zz==">`);
    NodeAssert.throws(
      () =>
        assertNoViewportHeightUnits(
          `<img src="${DATA_URI_PREFIX}AAAA"><style>.a{height:100vh}</style>`,
        ),
      /uses a viewport height unit/,
    );
  },
);

NodeTest.test("the exported viewport patterns agree with the guard", () => {
  NodeAssert.ok(NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX.test("height: 100vh"));
  NodeAssert.ok(NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX.test("height: 33.3dvh"));
  NodeAssert.ok(!NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX.test("width: 100vw"));
  NodeAssert.ok(FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX.test("calc(2 * svh)"));
  NodeAssert.ok(!FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX.test("--svh: 1px"));
  NodeAssert.ok(!FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX.test("vehicle"));
});

const VIDEO_DATA_URI_PREFIX = "data:video/mp4;base64,";

function buildVideoBundle(
  name,
  {
    videoBytes = 4096,
    withVideo = true,
    videoPath = "frames/capture--dark/clip.mp4",
    legacyBefore = false,
  } = {},
) {
  const root = NodePath.join(scratchRoot, name);
  const bundleDir = NodePath.join(root, "bundle");

  function write(relativePath, buffer) {
    const target = NodePath.join(bundleDir, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, buffer);
    return { relativePath, sha256: computeBufferSha256(buffer), bytes: buffer.length };
  }

  const frameId = "capture--dark";
  const frame = {
    frameId,
    title: "Captured Frame",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    outcome: "head-only",
    anchorLabel: null,
    metrics: null,
    after: {
      ...write(`frames/${frameId}/after.png`, makePngBuffer(64, 40, 5)),
      width: 64,
      height: 40,
    },
    sheet: {
      ...write(`frames/${frameId}/sheet.png`, makePngBuffer(100, 50, 6)),
      width: 100,
      height: 50,
    },
  };
  if (withVideo) {
    frame.video = {
      ...write(videoPath, Buffer.alloc(videoBytes, 7)),
      width: 1280,
      height: 720,
      mediaType: "video/mp4",
      codec: "h264",
      durationMs: 4200,
      side: "after",
    };
  }
  const manifest = buildManifest({
    mode: "single-revision",
    tier: "tier3-preview",
    revisions: legacyBefore
      ? { before: { sha: AFTER_SHA }, after: { sha: AFTER_SHA } }
      : { after: { sha: AFTER_SHA } },
    environment: { os: "darwin", arch: "arm64", chromiumVersion: "141.0.7390.37", dpr: 2 },
    coverageLimits: ["Imported from a Tier 3 preview run."],
    frames: [frame],
    generatedAt: GENERATED_AT,
  });
  return { bundleDir, manifest, outPath: NodePath.join(root, "out", "compare.html") };
}

NodeTest.test("a single-revision page has no base revision and embeds a small clip", async () => {
  const { bundleDir, manifest, outPath } = buildVideoBundle("single-video");
  const [frame] = manifest.frames;
  const result = await buildCompareHtml({ manifest, bundleDir, outPath });
  const html = NodeFS.readFileSync(outPath, "utf8");

  NodeAssert.equal(result.mode, "frames");
  NodeAssert.deepEqual(result.notes, []);
  NodeAssert.deepEqual(result.videos, [
    { relativePath: frame.video.relativePath, sha256: frame.video.sha256, embedded: true },
  ]);
  NodeAssert.ok(result.bytes < MAX_COMPARE_HTML_BYTES);
  NodeAssert.ok(html.includes("<title>PR visual capture bbbbbbb</title>"));
  NodeAssert.ok(!html.includes("PR visual comparison"));
  assertNoViewportHeightUnits(html);

  const data = readPageData(html);
  NodeAssert.deepEqual(data.provenance, {
    before7: null,
    after7: "bbbbbbb",
    tier: "tier3-preview",
    camera: "unrecorded",
    digest: computeManifestDigest(manifest).slice(0, 12),
    environment: manifest.environment,
    singleRevision: true,
  });
  NodeAssert.deepEqual(Object.keys(data.images), [frame.after.sha256]);
  NodeAssert.deepEqual(data.frames[0].images, {
    before: null,
    after: frame.after.sha256,
    diff: null,
    sheet: null,
  });
  NodeAssert.deepEqual(Object.keys(data.videos), [frame.video.sha256]);
  NodeAssert.equal(
    data.videos[frame.video.sha256],
    `${VIDEO_DATA_URI_PREFIX}${Buffer.alloc(4096, 7).toString("base64")}`,
  );
  NodeAssert.deepEqual(data.frames[0].video, {
    relativePath: frame.video.relativePath,
    sha256: frame.video.sha256,
    bytes: 4096,
    width: 1280,
    height: 720,
    durationMs: 4200,
    side: "after",
    embedded: true,
    note: null,
  });
});

NodeTest.test("a clip too large for the page budget ships in the bundle with a note", async () => {
  const { bundleDir, manifest, outPath } = buildVideoBundle("video-over-budget", {
    videoBytes: 16_000_000,
  });
  const [frame] = manifest.frames;
  const result = await buildCompareHtml({ manifest, bundleDir, outPath });
  const html = NodeFS.readFileSync(outPath, "utf8");

  NodeAssert.deepEqual(result.videos, [
    { relativePath: frame.video.relativePath, sha256: frame.video.sha256, embedded: false },
  ]);
  NodeAssert.ok(result.bytes < MAX_COMPARE_HTML_BYTES);
  NodeAssert.ok(!html.includes("data:video/mp4"));
  assertNoViewportHeightUnits(html);

  const data = readPageData(html);
  NodeAssert.equal(data.videos, undefined);
  NodeAssert.equal(data.frames[0].video.embedded, false);
  const { note } = data.frames[0].video;
  NodeAssert.match(note, /ships in the bundle directory/);
  NodeAssert.ok(note.includes(frame.video.relativePath));
  NodeAssert.ok(note.includes("15.3 MiB"));
  NodeAssert.ok(note.includes("4.2s"));
  NodeAssert.deepEqual(Object.keys(data.images), [frame.after.sha256]);
});

NodeTest.test("a clip that no longer matches its manifest hash is refused", async () => {
  const small = buildVideoBundle("video-hash-small");
  NodeFS.writeFileSync(
    NodePath.join(small.bundleDir, small.manifest.frames[0].video.relativePath),
    Buffer.alloc(4096, 9),
  );
  await NodeAssert.rejects(
    buildCompareHtml({
      manifest: small.manifest,
      bundleDir: small.bundleDir,
      outPath: small.outPath,
    }),
    /frames\/capture--dark\/clip\.mp4 does not match its manifest SHA-256/,
  );
  NodeAssert.equal(NodeFS.existsSync(small.outPath), false);

  const large = buildVideoBundle("video-hash-large", { videoBytes: 16_000_000 });
  NodeFS.writeFileSync(
    NodePath.join(large.bundleDir, large.manifest.frames[0].video.relativePath),
    Buffer.alloc(16_000_000, 9),
  );
  await NodeAssert.rejects(
    buildCompareHtml({
      manifest: large.manifest,
      bundleDir: large.bundleDir,
      outPath: large.outPath,
    }),
    /clip\.mp4 does not match its manifest SHA-256/,
  );
  NodeAssert.equal(NodeFS.existsSync(large.outPath), false);
});

NodeTest.test("a missing clip file or an unsafe clip path is refused", async () => {
  const missing = buildVideoBundle("video-missing");
  NodeFS.rmSync(NodePath.join(missing.bundleDir, missing.manifest.frames[0].video.relativePath));
  await NodeAssert.rejects(
    buildCompareHtml({
      manifest: missing.manifest,
      bundleDir: missing.bundleDir,
      outPath: missing.outPath,
    }),
    { code: "ENOENT" },
  );
  NodeAssert.equal(NodeFS.existsSync(missing.outPath), false);

  const unsafe = buildVideoBundle("video-unsafe");
  const broken = structuredClone(unsafe.manifest);
  broken.frames[0].video.relativePath = "../clip.mp4";
  await NodeAssert.rejects(
    buildCompareHtml({ manifest: broken, bundleDir: unsafe.bundleDir, outPath: unsafe.outPath }),
    (error) => {
      NodeAssert.ok(error instanceof ManifestValidationError);
      NodeAssert.match(error.errors.join("\n"), /frames\[0\]\.video\.relativePath/);
      return true;
    },
  );
  NodeAssert.equal(NodeFS.existsSync(unsafe.outPath), false);
});

NodeTest.test("renderCompareHtml embeds only the clips it is given and stays pure", () => {
  const { manifest } = buildVideoBundle("video-pure");
  const { sha256 } = manifest.frames[0].video;
  const videos = { [sha256]: `${VIDEO_DATA_URI_PREFIX}AAAA` };

  const embedded = renderCompareHtml({ manifest, images: {}, mode: "frames", videos });
  NodeAssert.equal(embedded, renderCompareHtml({ manifest, images: {}, mode: "frames", videos }));
  const embeddedData = readPageData(embedded);
  NodeAssert.equal(embeddedData.videos[sha256], `${VIDEO_DATA_URI_PREFIX}AAAA`);
  NodeAssert.equal(embeddedData.frames[0].video.embedded, true);
  NodeAssert.equal(embeddedData.frames[0].video.note, null);

  const bare = readPageData(renderCompareHtml({ manifest, images: {}, mode: "frames" }));
  NodeAssert.equal(bare.videos, undefined);
  NodeAssert.equal(bare.frames[0].video.embedded, false);
  NodeAssert.match(bare.frames[0].video.note, /ships in the bundle directory/);

  const sheets = readPageData(renderCompareHtml({ manifest, images: {}, mode: "sheets", videos }));
  NodeAssert.equal(sheets.frames[0].video.embedded, true);
});

NodeTest.test("a single-revision page without a clip adds no video data", async () => {
  const { bundleDir, manifest, outPath } = buildVideoBundle("single-no-video", {
    withVideo: false,
  });
  const result = await buildCompareHtml({ manifest, bundleDir, outPath });
  NodeAssert.deepEqual(result.videos, []);
  const data = readPageData(NodeFS.readFileSync(outPath, "utf8"));
  NodeAssert.equal(data.provenance.singleRevision, true);
  NodeAssert.equal(data.provenance.before7, null);
  NodeAssert.equal(Object.hasOwn(data, "videos"), false);
  NodeAssert.equal(Object.hasOwn(data.frames[0], "video"), false);
});

NodeTest.test("a legacy equal-SHA single-revision page is titled as one capture", () => {
  const { manifest } = buildVideoBundle("single-legacy", { legacyBefore: true, withVideo: false });
  const html = renderCompareHtml({ manifest, images: {}, mode: "frames" });
  NodeAssert.ok(html.includes("<title>PR visual capture bbbbbbb</title>"));
  const { provenance } = readPageData(html);
  NodeAssert.equal(provenance.singleRevision, true);
  NodeAssert.equal(provenance.before7, null);
  NodeAssert.equal(provenance.after7, "bbbbbbb");
});

NodeTest.test("a source-diff page without clips keeps its exact page data", async () => {
  const { bundleDir, manifest, outPath } = buildBundle("regression-no-video");
  const result = await buildCompareHtml({ manifest, bundleDir, outPath });
  NodeAssert.deepEqual(result.videos, []);
  const html = NodeFS.readFileSync(outPath, "utf8");
  NodeAssert.ok(html.includes("<title>PR visual comparison aaaaaaa to bbbbbbb</title>"));
  const data = readPageData(html);
  NodeAssert.equal(Object.hasOwn(data.provenance, "singleRevision"), false);
  NodeAssert.equal(data.provenance.before7, "aaaaaaa");
  NodeAssert.equal(Object.hasOwn(data, "videos"), false);
  NodeAssert.ok(data.frames.every((frame) => !Object.hasOwn(frame, "video")));
});

NodeTest.test("clip text with a viewport height unit is neutralized in the page", () => {
  const { manifest } = buildVideoBundle("video-vh", { videoPath: "clips/100vh.mp4" });
  const html = renderCompareHtml({ manifest, images: {}, mode: "frames" });
  assertNoViewportHeightUnits(html);
  NodeAssert.ok(!html.includes("100vh"));
  const { note } = readPageData(html).frames[0].video;
  NodeAssert.ok(note.includes(ZERO_WIDTH_SPACE));
  NodeAssert.ok(note.replaceAll(ZERO_WIDTH_SPACE, "").includes("clips/100vh.mp4"));
});
