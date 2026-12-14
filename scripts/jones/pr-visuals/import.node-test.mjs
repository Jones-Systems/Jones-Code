import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import pngjs from "pngjs";

import { readPngInfo } from "./diff.mjs";
import {
  IMPORT_SIDE_SCHEMA,
  ImportVisualError,
  VALID_IMPORT_SOURCES,
  importVisualBundle,
  loadImportedSide,
} from "./import.mjs";
import { computeBufferSha256, validateManifest } from "./manifest.mjs";

const { PNG } = pngjs;

const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-visuals-import-test-"));
NodeTest.after(() => {
  NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
});

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const GENERATED_AT = "2026-01-01T00:00:00.000Z";
const RANDOM_UUID_ONE = "3f2c1a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69";
const RANDOM_UUID_TWO = "9d8c7b6a-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const CHANGED_BLOCK = { x: 8, y: 8, width: 24, height: 16 };

function scratchPath(...segments) {
  return NodePath.join(scratchRoot, ...segments);
}

function gradientPixel(x, y, seed) {
  return [(x * 7 + seed) % 256, (y * 11 + seed * 3) % 256, ((x + y) * 5 + seed * 5) % 256, 255];
}

function pngBuffer({ width = 64, height = 48, seed = 1, block, flat = false } = {}) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let pixel = flat ? [10, 20, 30, 255] : gradientPixel(x, y, seed);
      const inside =
        block !== undefined &&
        x >= block.x &&
        x < block.x + block.width &&
        y >= block.y &&
        y < block.y + block.height;
      if (inside) pixel = [255 - pixel[0], 255 - pixel[1], 255 - pixel[2], 255];
      const offset = (y * width + x) * 4;
      png.data[offset] = pixel[0];
      png.data[offset + 1] = pixel[1];
      png.data[offset + 2] = pixel[2];
      png.data[offset + 3] = pixel[3];
    }
  }
  return PNG.sync.write(png);
}

function writeFile(target, bytes) {
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, bytes);
  return target;
}

function writePng(target, options) {
  const bytes = pngBuffer(options);
  writeFile(target, bytes);
  return computeBufferSha256(bytes);
}

function writeJson(target, value) {
  return writeFile(target, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSideManifest(target, side) {
  return writeJson(target, { schema: IMPORT_SIDE_SCHEMA, ...side });
}

function writeElectronRun(
  directory,
  { head, captures, status = "passed", receipt = true, corruptSha = false },
) {
  const entries = captures.map(({ name, ...options }) => {
    const sha256 = writePng(NodePath.join(directory, `${name}.png`), options);
    return {
      name,
      file: `${name}.png`,
      sha256: corruptSha ? "0".repeat(64) : sha256,
      width: 64,
      height: 48,
      scale: 2,
      theme: "dark",
      viewport: { width: 32, height: 24, scale: 2, renderedTheme: "dark" },
    };
  });
  writeJson(NodePath.join(directory, "manifest.json"), {
    schema: "jones-code-ui-evidence/v1",
    runId: `run-${head.slice(0, 7)}`,
    status,
    source: { head, dirty: false, patch: { file: "source.patch", sha256: "1".repeat(64) } },
    build: {
      desktop: { sha256: "2".repeat(64) },
      server: { sha256: "3".repeat(64) },
      web: { sha256: "4".repeat(64) },
      boot: { sha256: "5".repeat(64) },
      sourceCorrespondence: receipt
        ? {
            status: "receipt-matched",
            receipt: { sha256: "6".repeat(64), invocation: "pnpm build" },
          }
        : { status: "unproved", reason: "No qualified source-to-build receipt was supplied." },
    },
    runtime: {
      os: "linux",
      arch: "x64",
      chromiumVersion: "128.0.6613.84",
      electronVersion: "32.0.0",
    },
    coverage: { claims: [], notCovered: ["macOS", "packaged/fused builds"] },
    captures: entries,
  });
}

function writeProofSide(proveDir, side, { sha, status, captures }) {
  const written = captures.map(({ file, ...options }) => {
    const target = NodePath.join(proveDir, side, "results", "menu-test", file);
    writePng(target, options);
    return target;
  });
  return writeJson(NodePath.join(proveDir, `${side}.json`), {
    sha,
    status,
    title: "Menu > opens the dialog",
    steps: [],
    captures: written,
    videos: [],
  });
}

async function assertRejectsWithCode(run, code) {
  await NodeAssert.rejects(run, (error) => {
    NodeAssert.ok(
      error instanceof ImportVisualError,
      `expected an ImportVisualError, got ${error?.constructor?.name}: ${error?.message}`,
    );
    NodeAssert.equal(error.code, code, error.message);
    return true;
  });
}

function frameById(manifest, frameId) {
  const frame = manifest.frames.find((candidate) => candidate.frameId === frameId);
  NodeAssert.ok(frame, `expected a frame ${frameId} in ${manifest.frames.map((f) => f.frameId)}`);
  return frame;
}

function sha256OfFile(filePath) {
  return computeBufferSha256(NodeFS.readFileSync(filePath));
}

const MP4_PROBE = {
  format: {
    format_name: "mov,mp4,m4a,3gp,3g2,mj2",
    tags: { major_brand: "isom", compatible_brands: "isomiso2avc1mp41" },
    duration: "2.5",
  },
  streams: [
    {
      codec_type: "video",
      codec_name: "h264",
      width: 390,
      height: 844,
      duration: "2.5",
      disposition: { attached_pic: 0 },
    },
  ],
};

function makeExecFile({ available }) {
  return async (command) => {
    if (!available) {
      throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    }
    if (command === "ffprobe") return { stdout: JSON.stringify(MP4_PROBE), stderr: "" };
    throw new Error(`unexpected command ${command}`);
  };
}

NodeTest.test("the importer exposes the six producer sources and the side manifest schema", () => {
  NodeAssert.deepEqual(
    [...VALID_IMPORT_SOURCES],
    ["preview", "electron", "mobile-showcase", "mobile-audit", "agent-device", "scenario-proof"],
  );
  NodeAssert.equal(IMPORT_SIDE_SCHEMA, "jones-pr-visual-import-side/v1");
});

NodeTest.test(
  "an electron source-diff import pairs captures, keeps build receipts and writes a valid bundle",
  async () => {
    const baseDir = scratchPath("electron-diff", "base");
    const headDir = scratchPath("electron-diff", "head");
    writeElectronRun(baseDir, {
      head: BASE_SHA,
      receipt: false,
      captures: [
        { name: "open-menu", seed: 1 },
        { name: "settings", seed: 2 },
        { name: "legacy-panel", seed: 3 },
      ],
    });
    writeElectronRun(headDir, {
      head: HEAD_SHA,
      receipt: true,
      captures: [
        { name: "open-menu", seed: 1, block: CHANGED_BLOCK },
        { name: "settings", seed: 2 },
        { name: "new-panel", seed: 4 },
      ],
    });
    const outDir = scratchPath("electron-diff", "out");

    const result = await importVisualBundle({
      source: "electron",
      mode: "source-diff",
      beforeDir: baseDir,
      afterDir: headDir,
      outDir,
      generatedAt: GENERATED_AT,
    });
    const { manifest } = result;

    NodeAssert.equal(manifest.mode, "source-diff");
    NodeAssert.equal(manifest.tier, "tier4-native");
    NodeAssert.equal(manifest.revisions.before.sha, BASE_SHA);
    NodeAssert.equal(manifest.revisions.after.sha, HEAD_SHA);
    NodeAssert.deepEqual(manifest.environment, {
      os: "linux",
      arch: "x64",
      chromiumVersion: "128.0.6613.84",
      dpr: 2,
      electronVersion: "32.0.0",
    });
    NodeAssert.equal(manifest.importSource.producer, "electron");
    NodeAssert.equal(manifest.importSource.buildCorrespondence, "receipt-matched");
    NodeAssert.equal(manifest.importSource.receiptSha256, "6".repeat(64));
    NodeAssert.match(manifest.importSource.nativeFingerprint, /^[0-9a-f]{64}$/);
    NodeAssert.ok(manifest.coverageLimits.some((limit) => /unproved/.test(limit)));
    NodeAssert.ok(manifest.coverageLimits.some((limit) => /not covered/.test(limit)));

    const paired = frameById(manifest, "open-menu");
    NodeAssert.equal(paired.outcome, "paired");
    NodeAssert.ok(paired.metrics.changedPixels > 0);
    NodeAssert.ok(paired.sheet && paired.diff && paired.before && paired.after);
    NodeAssert.deepEqual(paired.viewport, { width: 32, height: 24 });
    const unchanged = frameById(manifest, "settings");
    NodeAssert.equal(unchanged.outcome, "unchanged");
    NodeAssert.equal(unchanged.metrics.changedPixels, 0);
    NodeAssert.equal(unchanged.sheet, undefined);
    const headOnly = frameById(manifest, "new-panel");
    NodeAssert.equal(headOnly.outcome, "head-only");
    NodeAssert.equal(headOnly.anchorLabel, "Base capture unavailable");
    NodeAssert.equal(headOnly.before, undefined);
    NodeAssert.ok(headOnly.sheet);
    NodeAssert.equal(manifest.frames.length, 3);
    NodeAssert.ok(result.warnings.some((warning) => /legacy-panel/.test(warning)));

    NodeAssert.equal(validateManifest(manifest).ok, true);
    NodeAssert.equal(result.bundleDir, outDir);
    NodeAssert.equal(
      JSON.parse(NodeFS.readFileSync(result.manifestPath, "utf8")).bundleId,
      manifest.bundleId,
    );
    const sheetPath = NodePath.join(outDir, paired.sheet.relativePath);
    NodeAssert.equal(sha256OfFile(sheetPath), paired.sheet.sha256);
    NodeAssert.equal((await readPngInfo(sheetPath)).width, paired.sheet.width);
    const html = NodeFS.readFileSync(result.compareHtmlPath, "utf8");
    NodeAssert.ok(html.includes("open-menu"));
  },
);

NodeTest.test("an electron import fails when the PNG bytes do not match the manifest", async () => {
  const tampered = scratchPath("electron-tamper", "tampered");
  writeElectronRun(tampered, {
    head: HEAD_SHA,
    corruptSha: true,
    captures: [{ name: "open-menu", seed: 1 }],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "electron", dir: tampered }),
    "sha-mismatch",
  );
  const outDir = scratchPath("electron-tamper", "out");
  await assertRejectsWithCode(
    () => importVisualBundle({ source: "electron", dir: tampered, outDir }),
    "sha-mismatch",
  );
  NodeAssert.equal(NodeFS.existsSync(outDir), false);

  const failedRun = scratchPath("electron-tamper", "failed-run");
  writeElectronRun(failedRun, {
    head: HEAD_SHA,
    status: "failed",
    captures: [{ name: "open-menu", seed: 1 }],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "electron", dir: failedRun }),
    "producer-not-passed",
  );
});

NodeTest.test("a preview single-revision import writes neutral head-only frames", async () => {
  const dir = scratchPath("preview-single", "captures");
  const homePath = NodePath.join(dir, "home.png");
  const settingsPath = NodePath.join(dir, "settings.png");
  writePng(homePath, { seed: 1 });
  writePng(settingsPath, { seed: 2 });
  const outDir = scratchPath("preview-single", "out");

  const result = await importVisualBundle({
    source: "preview",
    mode: "single-revision",
    files: [homePath, settingsPath],
    sha: HEAD_SHA,
    outDir,
    generatedAt: GENERATED_AT,
  });
  const { manifest } = result;

  NodeAssert.equal(manifest.mode, "single-revision");
  NodeAssert.equal(manifest.tier, "tier3-preview");
  NodeAssert.equal(manifest.revisions.before, null);
  NodeAssert.equal(manifest.revisions.camera, null);
  NodeAssert.equal(manifest.revisions.after.sha, HEAD_SHA);
  NodeAssert.deepEqual(
    manifest.frames.map((frame) => frame.frameId),
    ["home", "settings"],
  );
  for (const frame of manifest.frames) {
    NodeAssert.equal(frame.outcome, "head-only");
    NodeAssert.equal(frame.before, undefined);
    NodeAssert.equal(frame.diff, undefined);
    NodeAssert.ok(frame.sheet);
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(outDir, frame.sheet.relativePath)));
  }
  NodeAssert.ok(manifest.coverageLimits.some((limit) => /Single-revision evidence/.test(limit)));
  NodeAssert.equal(manifest.importSource.producer, "preview");
  NodeAssert.equal(manifest.importSource.buildCorrespondence, undefined);
  NodeAssert.equal(validateManifest(manifest).ok, true);
  NodeAssert.ok(NodeFS.existsSync(result.compareHtmlPath));
  NodeAssert.deepEqual(result.warnings, []);
});

NodeTest.test(
  "a preview source-diff refuses auto-generated names unless a side manifest labels them",
  async () => {
    const baseDir = scratchPath("preview-random", "base");
    const headDir = scratchPath("preview-random", "head");
    const baseName = `browser-screenshot-1734170000000-${RANDOM_UUID_ONE}.png`;
    const headName = `browser-screenshot-1734170005000-${RANDOM_UUID_TWO}.png`;
    writePng(NodePath.join(baseDir, baseName), { seed: 1 });
    writePng(NodePath.join(headDir, headName), { seed: 2 });

    await assertRejectsWithCode(
      () =>
        importVisualBundle({
          source: "preview",
          mode: "source-diff",
          beforeDir: baseDir,
          afterDir: headDir,
          beforeSha: BASE_SHA,
          afterSha: HEAD_SHA,
          outDir: scratchPath("preview-random", "rejected"),
        }),
      "unstable-capture-names",
    );

    // One revision never pairs, so the same names are fine there.
    const single = await importVisualBundle({
      source: "preview",
      mode: "single-revision",
      dir: headDir,
      sha: HEAD_SHA,
      outDir: scratchPath("preview-random", "single"),
      generatedAt: GENERATED_AT,
    });
    NodeAssert.equal(single.manifest.frames.length, 1);

    const environment = { os: "linux", arch: "x64", chromiumVersion: "128.0.0.0", dpr: 2 };
    const baseManifest = writeSideManifest(NodePath.join(baseDir, "side.json"), {
      revision: { sha: BASE_SHA },
      environment,
      captures: [
        { label: "Home page", file: baseName, theme: "light", viewport: { width: 32, height: 24 } },
      ],
    });
    const headManifest = writeSideManifest(NodePath.join(headDir, "side.json"), {
      revision: { sha: HEAD_SHA },
      environment,
      captures: [
        { label: "Home page", file: headName, theme: "light", viewport: { width: 32, height: 24 } },
      ],
    });

    const result = await importVisualBundle({
      source: "preview",
      mode: "source-diff",
      beforeManifest: baseManifest,
      afterManifest: headManifest,
      outDir: scratchPath("preview-random", "paired"),
      generatedAt: GENERATED_AT,
    });
    const frame = frameById(result.manifest, "home-page");
    NodeAssert.equal(frame.outcome, "paired");
    NodeAssert.equal(frame.theme, "light");
    NodeAssert.deepEqual(frame.viewport, { width: 32, height: 24 });
    NodeAssert.equal(result.manifest.environment.chromiumVersion, "128.0.0.0");
    NodeAssert.equal(result.manifest.environment.dpr, 2);
    NodeAssert.equal(validateManifest(result.manifest).ok, true);
  },
);

NodeTest.test(
  "a mobile showcase import keys frames by device, appearance, theme and scene",
  async () => {
    const baseRoot = scratchPath("showcase", "base");
    const headRoot = scratchPath("showcase", "head");
    const scenes = [
      "apple/iphone-6.9/light/t3-classic/home.png",
      "apple/iphone-6.9/dark/t3-classic/home.png",
      "google-play/phone/light/t3-classic/home.png",
    ];
    for (const [index, scene] of scenes.entries()) {
      writePng(NodePath.join(baseRoot, scene), { seed: index + 1 });
      writePng(NodePath.join(headRoot, scene), {
        seed: index + 1,
        ...(index === 0 ? { block: CHANGED_BLOCK } : {}),
      });
    }

    await assertRejectsWithCode(
      () =>
        importVisualBundle({
          source: "mobile-showcase",
          mode: "single-revision",
          dir: headRoot,
          outDir: scratchPath("showcase", "needs-sha"),
        }),
      "sha-required",
    );

    const diff = await importVisualBundle({
      source: "mobile-showcase",
      mode: "source-diff",
      beforeDir: baseRoot,
      afterDir: headRoot,
      beforeSha: BASE_SHA,
      afterSha: HEAD_SHA,
      outDir: scratchPath("showcase", "diff"),
      generatedAt: GENERATED_AT,
    });
    NodeAssert.equal(diff.manifest.tier, "tier4-native");
    NodeAssert.equal(diff.manifest.environment.chromiumVersion, "not-applicable (native capture)");
    NodeAssert.equal(diff.manifest.environment.os, "android+ios");
    const changed = frameById(diff.manifest, "apple-iphone-6-9--light--t3-classic--home");
    NodeAssert.equal(changed.outcome, "paired");
    NodeAssert.equal(changed.theme, "light");
    NodeAssert.equal(
      frameById(diff.manifest, "apple-iphone-6-9--dark--t3-classic--home").theme,
      "dark",
    );
    NodeAssert.equal(
      frameById(diff.manifest, "google-play-phone--light--t3-classic--home").outcome,
      "unchanged",
    );

    const single = await importVisualBundle({
      source: "mobile-showcase",
      mode: "single-revision",
      dir: headRoot,
      sha: HEAD_SHA,
      outDir: scratchPath("showcase", "single"),
      generatedAt: GENERATED_AT,
    });
    NodeAssert.equal(single.manifest.mode, "single-revision");
    NodeAssert.equal(single.manifest.frames.length, 3);
    NodeAssert.ok(single.manifest.frames.every((frame) => frame.outcome === "head-only"));
  },
);

NodeTest.test(
  "a mobile audit import reads the sidecar and ignores annotated diff sheets",
  async () => {
    const baseRoot = scratchPath("audit", "base");
    const headRoot = scratchPath("audit", "head");
    const audit = {
      platform: "ios",
      screen: "home",
      viewport: { width: 20, height: 30 },
      pixelDensity: 3,
      findings: [],
    };
    for (const [root, options] of [
      [baseRoot, { seed: 1 }],
      [headRoot, { seed: 1, block: { x: 4, y: 4, width: 20, height: 20 } }],
    ]) {
      writePng(NodePath.join(root, "ios", "home.png"), { width: 60, height: 90, ...options });
      writeJson(NodePath.join(root, "ios", "home.audit.json"), audit);
      writeJson(NodePath.join(root, "ios", "home.raw.json"), { nodes: [] });
      // The annotated report sheet `mobile-audit diff` writes beside the capture folders.
      writePng(NodePath.join(root, "ios-home.png"), { width: 60, height: 90, seed: 9 });
      writeFile(NodePath.join(root, "report.md"), "# Audit report\n");
    }

    const diff = await importVisualBundle({
      source: "mobile-audit",
      mode: "source-diff",
      beforeDir: baseRoot,
      afterDir: headRoot,
      beforeSha: BASE_SHA,
      afterSha: HEAD_SHA,
      outDir: scratchPath("audit", "diff"),
      generatedAt: GENERATED_AT,
    });
    NodeAssert.equal(diff.manifest.frames.length, 1);
    const frame = frameById(diff.manifest, "ios--home");
    NodeAssert.equal(frame.outcome, "paired");
    NodeAssert.deepEqual(frame.viewport, { width: 20, height: 30 });
    NodeAssert.equal(diff.manifest.environment.os, "ios");
    NodeAssert.equal(diff.manifest.environment.dpr, 3);
    NodeAssert.equal(validateManifest(diff.manifest).ok, true);

    const single = await importVisualBundle({
      source: "mobile-audit",
      mode: "single-revision",
      dir: headRoot,
      sha: HEAD_SHA,
      outDir: scratchPath("audit", "single"),
      generatedAt: GENERATED_AT,
    });
    NodeAssert.deepEqual(
      single.manifest.frames.map((candidate) => candidate.frameId),
      ["ios--home"],
    );
    NodeAssert.equal(single.manifest.frames[0].outcome, "head-only");

    writeJson(NodePath.join(headRoot, "ios", "home.audit.json"), { ...audit, platform: "android" });
    await assertRejectsWithCode(
      () => loadImportedSide({ source: "mobile-audit", dir: headRoot, fallbackSha: HEAD_SHA }),
      "audit-mismatch",
    );
  },
);

NodeTest.test("a scenario-proof import strips the step ordinal so runs pair by label", async () => {
  const proveDir = scratchPath("proof", "prove");
  const baseJson = writeProofSide(proveDir, "base", {
    sha: BASE_SHA,
    status: "failed",
    captures: [{ file: "001-open-menu.png", seed: 1 }],
  });
  const headJson = writeProofSide(proveDir, "head", {
    sha: HEAD_SHA,
    status: "passed",
    captures: [
      { file: "002-open-menu.png", seed: 1, block: CHANGED_BLOCK },
      { file: "003-confirm-dialog.png", seed: 5 },
    ],
  });

  const result = await importVisualBundle({
    source: "scenario-proof",
    mode: "source-diff",
    beforeManifest: baseJson,
    afterManifest: headJson,
    outDir: scratchPath("proof", "diff"),
    generatedAt: GENERATED_AT,
  });
  NodeAssert.equal(result.manifest.tier, "tier2-full-e2e");
  NodeAssert.equal(frameById(result.manifest, "open-menu").outcome, "paired");
  NodeAssert.equal(frameById(result.manifest, "confirm-dialog").outcome, "head-only");
  NodeAssert.equal(result.manifest.frames.length, 2);
  NodeAssert.equal(result.manifest.revisions.before.sha, BASE_SHA);
  NodeAssert.equal(result.manifest.revisions.after.sha, HEAD_SHA);
  NodeAssert.ok(result.manifest.coverageLimits.some((limit) => /ended failed/.test(limit)));
  NodeAssert.ok(result.manifest.coverageLimits.some((limit) => /ended passed/.test(limit)));
  NodeAssert.equal(validateManifest(result.manifest).ok, true);

  const ios = await importVisualBundle({
    source: "scenario-proof",
    mode: "single-revision",
    manifest: headJson,
    platform: "ios",
    outDir: scratchPath("proof", "ios"),
    generatedAt: GENERATED_AT,
  });
  NodeAssert.equal(ios.manifest.tier, "tier4-native");
  NodeAssert.equal(ios.manifest.mode, "single-revision");

  const errored = writeJson(NodePath.join(proveDir, "errored.json"), {
    sha: HEAD_SHA,
    status: "error",
    title: "",
    captures: [],
    videos: [],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "scenario-proof", manifestPath: errored }),
    "producer-not-usable",
  );
});

NodeTest.test("imports refuse symlinks and paths that leave the source folder", async () => {
  const dir = scratchPath("guards-paths", "captures");
  const realPath = NodePath.join(dir, "home.png");
  writePng(realPath, { seed: 1 });
  NodeFS.symlinkSync(realPath, NodePath.join(dir, "link.png"));
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", dir, fallbackSha: HEAD_SHA }),
    "symlink",
  );
  await assertRejectsWithCode(
    () =>
      loadImportedSide({
        source: "preview",
        files: [NodePath.join(dir, "link.png")],
        fallbackSha: HEAD_SHA,
      }),
    "symlink",
  );

  const manifestDir = scratchPath("guards-paths", "manifest");
  writePng(NodePath.join(manifestDir, "real.png"), { seed: 2 });
  NodeFS.symlinkSync(NodePath.join(manifestDir, "real.png"), NodePath.join(manifestDir, "via.png"));
  const viaLink = writeSideManifest(NodePath.join(manifestDir, "via-link.json"), {
    revision: { sha: HEAD_SHA },
    captures: [{ label: "via", file: "via.png" }],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", manifestPath: viaLink }),
    "symlink",
  );

  writePng(scratchPath("guards-paths", "outside.png"), { seed: 3 });
  const traversal = writeSideManifest(NodePath.join(manifestDir, "traversal.json"), {
    revision: { sha: HEAD_SHA },
    captures: [{ label: "outside", file: "../outside.png" }],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", manifestPath: traversal }),
    "path-traversal",
  );
  const absolute = writeSideManifest(NodePath.join(manifestDir, "absolute.json"), {
    revision: { sha: HEAD_SHA },
    captures: [{ label: "outside", file: scratchPath("guards-paths", "outside.png") }],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", manifestPath: absolute }),
    "path-traversal",
  );
});

NodeTest.test("imports refuse contradictory SHA attestations", async () => {
  const dir = scratchPath("guards-sha", "side");
  const homePath = NodePath.join(dir, "home.png");
  writePng(homePath, { seed: 1 });
  const manifestPath = writeSideManifest(NodePath.join(dir, "side.json"), {
    revision: { sha: BASE_SHA },
    captures: [{ label: "home", file: "home.png" }],
  });

  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", manifestPath, fallbackSha: HEAD_SHA }),
    "sha-contradiction",
  );
  const agreeing = await loadImportedSide({
    source: "preview",
    manifestPath,
    fallbackSha: BASE_SHA,
  });
  NodeAssert.equal(agreeing.revision.sha, BASE_SHA);
  NodeAssert.equal(agreeing.tier, "tier3-preview");
  NodeAssert.equal(agreeing.captures[0].key, "home");
  NodeAssert.ok(agreeing.captures[0].filePath.endsWith("home.png"));
  NodeAssert.match(agreeing.captures[0].sha256, /^[0-9a-f]{64}$/);

  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "preview",
        files: [homePath],
        sha: BASE_SHA,
        afterSha: HEAD_SHA,
        outDir: scratchPath("guards-sha", "conflicting-flags"),
      }),
    "sha-contradiction",
  );

  const electronDir = scratchPath("guards-sha", "electron");
  writeElectronRun(electronDir, { head: HEAD_SHA, captures: [{ name: "open-menu", seed: 1 }] });
  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "electron",
        dir: electronDir,
        sha: BASE_SHA,
        outDir: scratchPath("guards-sha", "electron-out"),
      }),
    "sha-contradiction",
  );
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", files: [homePath] }),
    "sha-required",
  );
});

NodeTest.test("imports refuse duplicate keys and corrupt or blank PNGs", async () => {
  const dir = scratchPath("guards-pngs", "side");
  writePng(NodePath.join(dir, "home.png"), { seed: 1 });
  const duplicateLabels = writeSideManifest(NodePath.join(dir, "duplicates.json"), {
    revision: { sha: HEAD_SHA },
    captures: [
      { label: "Home", file: "home.png" },
      { label: "home", file: "home.png" },
    ],
  });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", manifestPath: duplicateLabels }),
    "duplicate-key",
  );

  const first = writePng(NodePath.join(dir, "one", "home.png"), { seed: 1 });
  const second = writePng(NodePath.join(dir, "two", "home.png"), { seed: 2 });
  NodeAssert.notEqual(first, second);
  await assertRejectsWithCode(
    () =>
      loadImportedSide({
        source: "preview",
        files: [NodePath.join(dir, "one", "home.png"), NodePath.join(dir, "two", "home.png")],
        fallbackSha: HEAD_SHA,
      }),
    "duplicate-key",
  );

  const broken = writeFile(NodePath.join(dir, "broken.png"), "this is not a png");
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", files: [broken], fallbackSha: HEAD_SHA }),
    "invalid-png",
  );
  const blank = NodePath.join(dir, "blank.png");
  writePng(blank, { flat: true });
  await assertRejectsWithCode(
    () => loadImportedSide({ source: "preview", files: [blank], fallbackSha: HEAD_SHA }),
    "invalid-png",
  );
});

NodeTest.test("a source-diff import needs two revisions and at least one real pair", async () => {
  const baseDir = scratchPath("guards-pairs", "base");
  const headDir = scratchPath("guards-pairs", "head");
  writePng(NodePath.join(baseDir, "alpha.png"), { seed: 1 });
  writePng(NodePath.join(headDir, "beta.png"), { seed: 2 });
  const sourceDiff = {
    source: "preview",
    mode: "source-diff",
    beforeDir: baseDir,
    afterDir: headDir,
  };

  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        ...sourceDiff,
        beforeSha: HEAD_SHA,
        afterSha: HEAD_SHA,
        outDir: scratchPath("guards-pairs", "same-revision"),
      }),
    "identical-revisions",
  );
  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        ...sourceDiff,
        beforeSha: BASE_SHA,
        afterSha: HEAD_SHA,
        outDir: scratchPath("guards-pairs", "no-pairs"),
      }),
    "no-pairs",
  );

  const sameNameDir = scratchPath("guards-pairs", "same-name");
  writePng(NodePath.join(sameNameDir, "alpha.png"), { seed: 3 });
  const dprTwo = writeSideManifest(NodePath.join(sameNameDir, "side.json"), {
    revision: { sha: HEAD_SHA },
    environment: { os: "linux", arch: "x64", chromiumVersion: "128.0.0.0", dpr: 2 },
    captures: [{ label: "alpha", file: "alpha.png" }],
  });
  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "preview",
        mode: "source-diff",
        beforeDir: baseDir,
        afterManifest: dprTwo,
        beforeSha: BASE_SHA,
        outDir: scratchPath("guards-pairs", "environment"),
      }),
    "environment-mismatch",
  );

  const darkManifest = writeSideManifest(NodePath.join(baseDir, "dark.json"), {
    revision: { sha: BASE_SHA },
    captures: [{ label: "alpha", file: "alpha.png", theme: "dark" }],
  });
  const lightManifest = writeSideManifest(NodePath.join(sameNameDir, "light.json"), {
    revision: { sha: HEAD_SHA },
    captures: [{ label: "alpha", file: "alpha.png", theme: "light" }],
  });
  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "preview",
        mode: "source-diff",
        beforeManifest: darkManifest,
        afterManifest: lightManifest,
        outDir: scratchPath("guards-pairs", "theme"),
      }),
    "theme-mismatch",
  );

  await assertRejectsWithCode(
    () => importVisualBundle({ source: "figma", outDir: scratchPath("guards-pairs", "source") }),
    "invalid-source",
  );
  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "preview",
        mode: "single-revision",
        dir: headDir,
        sha: HEAD_SHA,
        beforeDir: baseDir,
        outDir: scratchPath("guards-pairs", "single-with-base"),
      }),
    "invalid-options",
  );
  const occupied = scratchPath("guards-pairs", "occupied");
  writeFile(NodePath.join(occupied, "keep.txt"), "already here");
  await assertRejectsWithCode(
    () => importVisualBundle({ source: "preview", dir: headDir, sha: HEAD_SHA, outDir: occupied }),
    "out-dir-not-empty",
  );
});

NodeTest.test("an optional recording is attached as an MP4 frame video", async () => {
  const dir = scratchPath("recording", "captures");
  const homePath = NodePath.join(dir, "home.png");
  const settingsPath = NodePath.join(dir, "settings.png");
  writePng(homePath, { seed: 1 });
  writePng(settingsPath, { seed: 2 });
  const clipBytes = Buffer.from("not really an mp4; ffprobe is mocked");
  const clipPath = writeFile(NodePath.join(dir, "clip.mp4"), clipBytes);

  const result = await importVisualBundle({
    source: "agent-device",
    mode: "single-revision",
    files: [homePath, settingsPath],
    sha: HEAD_SHA,
    recordingPath: clipPath,
    recordingLabel: "settings",
    execFile: makeExecFile({ available: true }),
    outDir: scratchPath("recording", "attached"),
    generatedAt: GENERATED_AT,
  });
  const { manifest } = result;
  NodeAssert.equal(manifest.tier, "tier4-native");
  NodeAssert.equal(frameById(manifest, "home").video, undefined);
  const { video } = frameById(manifest, "settings");
  NodeAssert.deepEqual(video, {
    relativePath: "frames/settings/recording.mp4",
    sha256: computeBufferSha256(clipBytes),
    bytes: clipBytes.length,
    width: 390,
    height: 844,
    mediaType: "video/mp4",
    codec: "h264",
    durationMs: 2500,
    side: "after",
  });
  NodeAssert.ok(NodeFS.existsSync(NodePath.join(result.bundleDir, video.relativePath)));
  NodeAssert.deepEqual(result.warnings, []);
  NodeAssert.equal(validateManifest(manifest).ok, true);

  const portable = scratchPath("recording", "portable");
  writePng(NodePath.join(portable, "checkout.png"), { seed: 4 });
  writeFile(NodePath.join(portable, "checkout.mp4"), clipBytes);
  const sideManifest = writeSideManifest(NodePath.join(portable, "side.json"), {
    revision: { sha: HEAD_SHA },
    captures: [{ label: "checkout", file: "checkout.png", recording: "checkout.mp4" }],
  });
  const fromManifest = await importVisualBundle({
    source: "agent-device",
    mode: "single-revision",
    manifest: sideManifest,
    execFile: makeExecFile({ available: true }),
    outDir: scratchPath("recording", "portable-out"),
    generatedAt: GENERATED_AT,
  });
  NodeAssert.equal(frameById(fromManifest.manifest, "checkout").video.side, "after");

  await assertRejectsWithCode(
    () =>
      importVisualBundle({
        source: "agent-device",
        files: [homePath],
        sha: HEAD_SHA,
        recordingPath: clipPath,
        recordingLabel: "does-not-exist",
        execFile: makeExecFile({ available: true }),
        outDir: scratchPath("recording", "unknown-label"),
      }),
    "unknown-recording-label",
  );
});

NodeTest.test("a recording that cannot be prepared is omitted with a warning", async () => {
  const dir = scratchPath("recording-missing-tools", "captures");
  const homePath = NodePath.join(dir, "home.png");
  writePng(homePath, { seed: 1 });
  const clipPath = writeFile(NodePath.join(dir, "clip.mp4"), "not really an mp4");

  const result = await importVisualBundle({
    source: "agent-device",
    mode: "single-revision",
    files: [homePath],
    sha: HEAD_SHA,
    recordingPath: clipPath,
    execFile: makeExecFile({ available: false }),
    outDir: scratchPath("recording-missing-tools", "out"),
    generatedAt: GENERATED_AT,
  });
  NodeAssert.equal(frameById(result.manifest, "home").video, undefined);
  NodeAssert.ok(
    result.warnings.some((warning) => /omitted/.test(warning) && /ffprobe/.test(warning)),
    `expected an omission warning, got ${JSON.stringify(result.warnings)}`,
  );
  NodeAssert.equal(validateManifest(result.manifest).ok, true);
  NodeAssert.equal(
    NodeFS.existsSync(NodePath.join(result.bundleDir, "frames/home/recording.mp4")),
    false,
  );
});
