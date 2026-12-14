import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import pngjs from "pngjs";

import { PngReadError, comparePngFiles, isFlatColor, readPngInfo } from "./diff.mjs";
import { computeFileSha256 } from "./manifest.mjs";
import {
  SHEET_FONT_FAMILY,
  composeComparisonSheet,
  computeSheetLayout,
  describeSheetCopy,
  isSingleRevisionSheet,
} from "./sheet.mjs";

const { PNG } = pngjs;

const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-visuals-diff-test-"));
NodeTest.after(() => {
  NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
});

const sharpAvailable = await import("sharp").then(
  () => true,
  () => false,
);

function gradientPixel(x, y, seed) {
  return [(x * 7 + seed) % 256, (y * 11 + seed * 3) % 256, ((x + y) * 5 + seed * 5) % 256, 255];
}

function makePng(width, height, { seed = 1, paint } = {}) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = paint?.(x, y) ?? gradientPixel(x, y, seed);
      const offset = (y * width + x) * 4;
      png.data[offset] = pixel[0];
      png.data[offset + 1] = pixel[1];
      png.data[offset + 2] = pixel[2];
      png.data[offset + 3] = pixel[3];
    }
  }
  return png;
}

function writePng(name, png) {
  const target = NodePath.join(scratchRoot, name);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, PNG.sync.write(png));
  return target;
}

function writeGradient(name, width, height, options) {
  return writePng(name, makePng(width, height, options));
}

function decode(filePath) {
  return PNG.sync.read(NodeFS.readFileSync(filePath));
}

function pixelAt(png, x, y) {
  const offset = (y * png.width + x) * 4;
  return [png.data[offset], png.data[offset + 1], png.data[offset + 2], png.data[offset + 3]];
}

function rgba(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255, 255];
}

function invertInBlock(x, y, seed, block) {
  const pixel = gradientPixel(x, y, seed);
  const inside =
    x >= block.x && x < block.x + block.width && y >= block.y && y < block.y + block.height;
  return inside ? [255 - pixel[0], 255 - pixel[1], 255 - pixel[2], 255] : pixel;
}

NodeTest.test("identical images report zero changed pixels and write no diff", async () => {
  const before = writeGradient("identical/before.png", 64, 48);
  const after = writeGradient("identical/after.png", 64, 48);
  const diffPath = NodePath.join(scratchRoot, "identical/diff.png");
  const result = await comparePngFiles(before, after, diffPath);
  NodeAssert.deepEqual(result, {
    changedPixels: 0,
    totalPixels: 64 * 48,
    diffRatio: 0,
    dimensionsChanged: false,
    beforeWidth: 64,
    beforeHeight: 48,
    afterWidth: 64,
    afterHeight: 48,
    bounds: null,
    diffWritten: false,
  });
  NodeAssert.equal(NodeFS.existsSync(diffPath), false);
});

NodeTest.test("a changed block is counted, bounded and painted on the diff overlay", async () => {
  const block = { x: 10, y: 5, width: 3, height: 2 };
  const before = writeGradient("block/before.png", 64, 48);
  const after = writePng(
    "block/after.png",
    makePng(64, 48, { paint: (x, y) => invertInBlock(x, y, 1, block) }),
  );
  const diffPath = NodePath.join(scratchRoot, "block/nested/deeper/diff.png");
  const result = await comparePngFiles(before, after, diffPath);

  NodeAssert.equal(result.changedPixels, 6);
  NodeAssert.equal(result.totalPixels, 64 * 48);
  NodeAssert.equal(result.diffRatio, 6 / (64 * 48));
  NodeAssert.equal(result.dimensionsChanged, false);
  NodeAssert.deepEqual(result.bounds, { minX: 10, minY: 5, maxX: 12, maxY: 6 });
  NodeAssert.equal(result.diffWritten, true);

  const overlay = decode(diffPath);
  NodeAssert.equal(overlay.width, 64);
  NodeAssert.equal(overlay.height, 48);
  NodeAssert.deepEqual(pixelAt(overlay, 11, 5), [255, 45, 120, 255]);
  NodeAssert.deepEqual(pixelAt(overlay, 4, 5), [56, 189, 248, 255]);
  NodeAssert.deepEqual(pixelAt(overlay, 11, 0), [56, 189, 248, 255]);

  const source = decode(after);
  const [red, green, blue] = pixelAt(source, 40, 40);
  const gray = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
  const dimmed = Math.round(gray * 0.4);
  NodeAssert.deepEqual(pixelAt(overlay, 40, 40), [dimmed, dimmed, dimmed, 255]);
});

NodeTest.test("the diff overlay is only written when something changed", async () => {
  const before = writeGradient("overlay-gate/before.png", 32, 32);
  const after = writeGradient("overlay-gate/after.png", 32, 32, { seed: 9 });
  const withoutPath = await comparePngFiles(before, after);
  NodeAssert.equal(withoutPath.diffWritten, false);
  NodeAssert.ok(withoutPath.changedPixels > 0);
  const withEmptyPath = await comparePngFiles(before, after, "");
  NodeAssert.equal(withEmptyPath.diffWritten, false);
  NodeAssert.equal(withEmptyPath.changedPixels, withoutPath.changedPixels);
});

NodeTest.test("a one-step alpha difference still counts as changed at zero tolerance", async () => {
  const before = writeGradient("alpha/before.png", 16, 16);
  const after = writePng(
    "alpha/after.png",
    makePng(16, 16, {
      paint: (x, y) => {
        const pixel = gradientPixel(x, y, 1);
        return x === 3 && y === 4 ? [pixel[0], pixel[1], pixel[2], 254] : pixel;
      },
    }),
  );
  const result = await comparePngFiles(before, after);
  NodeAssert.equal(result.changedPixels, 1);
  NodeAssert.deepEqual(result.bounds, { minX: 3, minY: 4, maxX: 3, maxY: 4 });
});

NodeTest.test("channelTolerance ignores small per-channel differences only", async () => {
  const block = { x: 2, y: 2, width: 4, height: 4 };
  const before = writeGradient("tolerance/before.png", 24, 24);
  const after = writePng(
    "tolerance/after.png",
    makePng(24, 24, {
      paint: (x, y) => {
        const pixel = gradientPixel(x, y, 1);
        const inside =
          x >= block.x && x < block.x + block.width && y >= block.y && y < block.y + block.height;
        if (!inside) return pixel;
        const shift = (value) => (value < 128 ? value + 2 : value - 2);
        return [shift(pixel[0]), shift(pixel[1]), shift(pixel[2]), 255];
      },
    }),
  );
  NodeAssert.equal((await comparePngFiles(before, after)).changedPixels, 16);
  NodeAssert.equal(
    (await comparePngFiles(before, after, undefined, { channelTolerance: 1 })).changedPixels,
    16,
  );
  NodeAssert.equal(
    (await comparePngFiles(before, after, undefined, { channelTolerance: 2 })).changedPixels,
    0,
  );
});

NodeTest.test("a larger after image counts its extra area as changed", async () => {
  const before = writeGradient("grow/before.png", 20, 10);
  const after = writeGradient("grow/after.png", 24, 12);
  const diffPath = NodePath.join(scratchRoot, "grow/diff.png");
  const result = await comparePngFiles(before, after, diffPath);
  NodeAssert.equal(result.totalPixels, 24 * 12);
  NodeAssert.equal(result.changedPixels, 24 * 12 - 20 * 10);
  NodeAssert.equal(result.dimensionsChanged, true);
  NodeAssert.equal(result.beforeWidth, 20);
  NodeAssert.equal(result.afterWidth, 24);
  NodeAssert.deepEqual(result.bounds, { minX: 0, minY: 0, maxX: 23, maxY: 11 });
  const overlay = decode(diffPath);
  NodeAssert.equal(overlay.width, 24);
  NodeAssert.equal(overlay.height, 12);
  NodeAssert.deepEqual(pixelAt(overlay, 20, 5), [255, 45, 120, 255]);
  NodeAssert.deepEqual(pixelAt(overlay, 22, 5), [56, 189, 248, 255]);
});

NodeTest.test("a smaller after image counts the area it lost as changed", async () => {
  const before = writeGradient("shrink/before.png", 24, 12);
  const after = writeGradient("shrink/after.png", 20, 10);
  const result = await comparePngFiles(before, after);
  NodeAssert.equal(result.totalPixels, 24 * 12);
  NodeAssert.equal(result.changedPixels, 24 * 12 - 20 * 10);
  NodeAssert.equal(result.dimensionsChanged, true);
  NodeAssert.equal(result.beforeHeight, 12);
  NodeAssert.equal(result.afterHeight, 10);
});

NodeTest.test("a flat capture is rejected unless flat images are explicitly allowed", async () => {
  const flat = writePng("flat/flat.png", makePng(16, 16, { paint: () => [12, 34, 56, 255] }));
  const varied = writeGradient("flat/varied.png", 16, 16);
  await NodeAssert.rejects(readPngInfo(flat), (error) => {
    NodeAssert.ok(error instanceof PngReadError);
    NodeAssert.match(error.message, /single flat color, so it is a blank capture/);
    return true;
  });
  await NodeAssert.rejects(comparePngFiles(flat, varied), /blank capture/);
  await NodeAssert.rejects(comparePngFiles(varied, flat), /blank capture/);

  const info = await readPngInfo(flat, { allowFlat: true });
  NodeAssert.equal(info.width, 16);
  const same = await comparePngFiles(flat, flat, undefined, { allowFlat: true });
  NodeAssert.equal(same.changedPixels, 0);
});

NodeTest.test("isFlatColor tells flat pixels from varied ones", () => {
  const flat = {
    width: 2,
    height: 2,
    data: Buffer.from([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]),
  };
  NodeAssert.equal(isFlatColor(flat), true);
  const lastDiffers = {
    width: 2,
    height: 2,
    data: Buffer.from([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 5]),
  };
  NodeAssert.equal(isFlatColor(lastDiffers), false);
  NodeAssert.equal(isFlatColor({ width: 0, height: 0, data: Buffer.alloc(0) }), true);
});

NodeTest.test("readPngInfo returns the decoded size, pixels and file size", async () => {
  const filePath = writeGradient("info/info.png", 30, 20, { seed: 4 });
  const info = await readPngInfo(filePath);
  NodeAssert.equal(info.width, 30);
  NodeAssert.equal(info.height, 20);
  NodeAssert.equal(info.bytes, NodeFS.statSync(filePath).size);
  NodeAssert.deepEqual([...info.data.subarray(0, 4)], gradientPixel(0, 0, 4));
});

NodeTest.test(
  "a missing, non-PNG or truncated file is a PngReadError with a clear reason",
  async () => {
    const missing = NodePath.join(scratchRoot, "broken/missing.png");
    await NodeAssert.rejects(readPngInfo(missing), (error) => {
      NodeAssert.ok(error instanceof PngReadError);
      NodeAssert.match(error.message, /Could not read/);
      NodeAssert.equal(error.cause?.code, "ENOENT");
      return true;
    });

    const text = NodePath.join(scratchRoot, "broken/not-a-png.png");
    NodeFS.mkdirSync(NodePath.dirname(text), { recursive: true });
    NodeFS.writeFileSync(text, "this is definitely not a png file");
    await NodeAssert.rejects(readPngInfo(text), /not a PNG file: the signature is wrong/);

    const tiny = NodePath.join(scratchRoot, "broken/tiny.png");
    NodeFS.writeFileSync(tiny, Buffer.from([0x89, 0x50]));
    await NodeAssert.rejects(readPngInfo(tiny), /signature is wrong/);

    const whole = PNG.sync.write(makePng(64, 48));
    const truncated = NodePath.join(scratchRoot, "broken/truncated.png");
    NodeFS.writeFileSync(truncated, whole.subarray(0, Math.floor(whole.length / 2)));
    await NodeAssert.rejects(readPngInfo(truncated), (error) => {
      NodeAssert.ok(error instanceof PngReadError);
      NodeAssert.match(error.message, /not a decodable PNG/);
      NodeAssert.ok(error.cause instanceof Error);
      return true;
    });
  },
);

NodeTest.test("computeSheetLayout lays out a paired sheet at full size", () => {
  const layout = computeSheetLayout({
    before: { width: 320, height: 200 },
    after: { width: 320, height: 200 },
  });
  NodeAssert.deepEqual(layout, {
    scale: 1,
    bannerHeight: 64,
    headerY: 92,
    imageY: 126,
    contentHeight: 200,
    columns: [
      { role: "before", x: 16, width: 320, height: 200 },
      { role: "after", x: 352, width: 320, height: 200 },
    ],
    canvas: { width: 720, height: 342 },
  });
});

NodeTest.test("computeSheetLayout gives a head-only sheet a single after column", () => {
  const layout = computeSheetLayout({ after: { width: 320, height: 200 } });
  NodeAssert.deepEqual(layout.columns, [{ role: "after", x: 16, width: 320, height: 200 }]);
  NodeAssert.deepEqual(layout.canvas, { width: 720, height: 342 });
});

NodeTest.test("computeSheetLayout makes room for an anchor note under the banner", () => {
  const layout = computeSheetLayout({
    before: { width: 320, height: 200 },
    after: { width: 320, height: 200 },
    hasAnchorNote: true,
  });
  NodeAssert.equal(layout.bannerHeight, 84);
  NodeAssert.equal(layout.headerY, 112);
  NodeAssert.equal(layout.imageY, 146);
  NodeAssert.deepEqual(layout.canvas, { width: 720, height: 362 });
});

NodeTest.test("computeSheetLayout scales both columns by the same factor", () => {
  const even = computeSheetLayout({
    before: { width: 2560, height: 1000 },
    after: { width: 2560, height: 1000 },
  });
  NodeAssert.equal(even.scale, 0.5);
  NodeAssert.deepEqual(even.columns, [
    { role: "before", x: 16, width: 1280, height: 500 },
    { role: "after", x: 1312, width: 1280, height: 500 },
  ]);
  NodeAssert.deepEqual(even.canvas, { width: 2608, height: 642 });

  const mixed = computeSheetLayout({
    before: { width: 1000, height: 500 },
    after: { width: 2000, height: 800 },
  });
  NodeAssert.equal(mixed.scale, 0.64);
  NodeAssert.deepEqual(mixed.columns, [
    { role: "before", x: 16, width: 640, height: 320 },
    { role: "after", x: 672, width: 1280, height: 512 },
  ]);
  NodeAssert.deepEqual(mixed.canvas, { width: 1968, height: 654 });
});

NodeTest.test(
  "computeSheetLayout never scales an image up and keeps each column's own height",
  () => {
    const layout = computeSheetLayout({
      before: { width: 320, height: 200 },
      after: { width: 320, height: 300 },
    });
    NodeAssert.equal(layout.scale, 1);
    NodeAssert.equal(layout.contentHeight, 300);
    NodeAssert.deepEqual(
      layout.columns.map((column) => column.height),
      [200, 300],
    );
    NodeAssert.equal(layout.canvas.height, 126 + 300 + 16);
  },
);

NodeTest.test("the sheet font stack names a portable fallback", () => {
  NodeAssert.match(SHEET_FONT_FAMILY, /sans-serif$/);
});

const SHEET_COLORS = {
  canvas: rgba("#0b1220"),
  banner: rgba("#1e293b"),
  well: rgba("#0f172a"),
  border: rgba("#334155"),
  beforeHeader: rgba("#334155"),
  anchoredHeader: rgba("#4a3412"),
  afterHeader: rgba("#14392b"),
  paired: rgba("#3b82f6"),
  anchored: rgba("#f59e0b"),
  headOnly: rgba("#22c55e"),
};

NodeTest.test(
  "a paired sheet stitches both captures at 1:1 with the planned geometry",
  async () => {
    const before = writeGradient("sheet-paired/before.png", 320, 200, { seed: 2 });
    const after = writeGradient("sheet-paired/after.png", 320, 200, { seed: 5 });
    const outPath = NodePath.join(scratchRoot, "sheet-paired/nested/sheet.png");
    const result = await composeComparisonSheet({
      beforePath: before,
      afterPath: after,
      outPath,
      title: "Chat Thread",
      frameId: "chatThreadLinks--dark",
      theme: "dark",
      viewport: { width: 1440, height: 900 },
      dpr: 2,
      tier: "tier1-web-vitest",
      beforeSha: "a".repeat(40),
      afterSha: "b".repeat(40),
      outcome: "paired",
      diffRatio: 0.0012,
      changedPixels: 6240,
      renderer: "pngjs",
    });
    NodeAssert.equal(result.renderer, "pngjs");
    NodeAssert.equal(result.path, outPath);
    NodeAssert.equal(result.width, 720);
    NodeAssert.equal(result.height, 342);
    NodeAssert.equal(result.bytes, NodeFS.statSync(outPath).size);
    NodeAssert.equal(result.sha256, await computeFileSha256(outPath));

    const sheet = decode(outPath);
    NodeAssert.deepEqual(pixelAt(sheet, 0, 0), SHEET_COLORS.canvas);
    NodeAssert.deepEqual(pixelAt(sheet, 100, 30), SHEET_COLORS.banner);
    NodeAssert.deepEqual(pixelAt(sheet, 20, 30), SHEET_COLORS.paired);
    NodeAssert.deepEqual(pixelAt(sheet, 21, 100), SHEET_COLORS.beforeHeader);
    NodeAssert.deepEqual(pixelAt(sheet, 357, 100), SHEET_COLORS.afterHeader);
    NodeAssert.deepEqual(pixelAt(sheet, 343, 150), SHEET_COLORS.canvas);
    NodeAssert.deepEqual(pixelAt(sheet, 15, 150), SHEET_COLORS.border);

    const beforeSource = decode(before);
    const afterSource = decode(after);
    for (const [x, y] of [
      [0, 0],
      [5, 7],
      [319, 199],
      [160, 100],
    ]) {
      NodeAssert.deepEqual(pixelAt(sheet, 16 + x, 126 + y), pixelAt(beforeSource, x, y));
      NodeAssert.deepEqual(pixelAt(sheet, 352 + x, 126 + y), pixelAt(afterSource, x, y));
    }
  },
);

NodeTest.test(
  "an anchored sheet reserves room for the anchor note and tints the before header",
  async () => {
    const before = writeGradient("sheet-anchored/before.png", 320, 200, { seed: 2 });
    const after = writeGradient("sheet-anchored/after.png", 320, 200, { seed: 5 });
    const base = {
      beforePath: before,
      afterPath: after,
      title: "Thread Details",
      frameId: "threadDetails--dark",
      theme: "dark",
      viewport: { width: 1440, height: 900 },
      dpr: 2,
      tier: "tier1-web-vitest",
      beforeSha: "a".repeat(40),
      afterSha: "b".repeat(40),
      outcome: "anchored",
      diffRatio: 0.003,
      changedPixels: 15000,
      renderer: "pngjs",
    };
    const withNote = await composeComparisonSheet({
      ...base,
      outPath: NodePath.join(scratchRoot, "sheet-anchored/with-note.png"),
      anchorLabel: "Start Side Chat is not present on base",
    });
    NodeAssert.equal(withNote.height, 362);
    const sheet = decode(withNote.path);
    NodeAssert.deepEqual(pixelAt(sheet, 20, 30), SHEET_COLORS.anchored);
    NodeAssert.deepEqual(pixelAt(sheet, 21, 120), SHEET_COLORS.anchoredHeader);
    NodeAssert.deepEqual(pixelAt(sheet, 357, 120), SHEET_COLORS.afterHeader);

    const withoutNote = await composeComparisonSheet({
      ...base,
      outPath: NodePath.join(scratchRoot, "sheet-anchored/without-note.png"),
    });
    NodeAssert.equal(withoutNote.height, 342);
  },
);

NodeTest.test(
  "a head-only sheet shows only the after capture and needs no before image",
  async () => {
    const after = writeGradient("sheet-head-only/after.png", 320, 200, { seed: 6 });
    const result = await composeComparisonSheet({
      beforePath: NodePath.join(scratchRoot, "sheet-head-only/does-not-exist.png"),
      afterPath: after,
      outPath: NodePath.join(scratchRoot, "sheet-head-only/sheet.png"),
      title: "Side Chat Open",
      frameId: "sideChat--dark",
      theme: "dark",
      viewport: { width: 1440, height: 900 },
      dpr: 2,
      tier: "tier1-web-vitest",
      beforeSha: "a".repeat(40),
      afterSha: "b".repeat(40),
      outcome: "head-only",
      anchorLabel: "Side chat does not exist on base",
      renderer: "pngjs",
    });
    NodeAssert.equal(result.width, 720);
    NodeAssert.equal(result.height, 362);
    const sheet = decode(result.path);
    const source = decode(after);
    NodeAssert.deepEqual(pixelAt(sheet, 20, 30), SHEET_COLORS.headOnly);
    NodeAssert.deepEqual(pixelAt(sheet, 21, 120), SHEET_COLORS.afterHeader);
    NodeAssert.deepEqual(pixelAt(sheet, 16 + 9, 146 + 11), pixelAt(source, 9, 11));
    NodeAssert.deepEqual(pixelAt(sheet, 400, 200), SHEET_COLORS.canvas);

    const noBefore = await composeComparisonSheet({
      afterPath: after,
      outPath: NodePath.join(scratchRoot, "sheet-head-only/no-before.png"),
      outcome: "head-only",
      renderer: "pngjs",
    });
    NodeAssert.equal(noBefore.height, 342);
  },
);

NodeTest.test("columns of different heights share the taller content area", async () => {
  const before = writeGradient("sheet-heights/before.png", 320, 200, { seed: 2 });
  const after = writeGradient("sheet-heights/after.png", 320, 300, { seed: 5 });
  const result = await composeComparisonSheet({
    beforePath: before,
    afterPath: after,
    outPath: NodePath.join(scratchRoot, "sheet-heights/sheet.png"),
    outcome: "paired",
    renderer: "pngjs",
  });
  NodeAssert.equal(result.height, 126 + 300 + 16);
  const sheet = decode(result.path);
  NodeAssert.deepEqual(pixelAt(sheet, 20, 126 + 250), SHEET_COLORS.well);
  NodeAssert.deepEqual(pixelAt(sheet, 356, 126 + 250), pixelAt(decode(after), 4, 250));
});

NodeTest.test("wide captures are scaled down to a shared column width", async () => {
  const before = writeGradient("sheet-wide/before.png", 1600, 100, { seed: 2 });
  const after = writeGradient("sheet-wide/after.png", 1600, 100, { seed: 3 });
  const result = await composeComparisonSheet({
    beforePath: before,
    afterPath: after,
    outPath: NodePath.join(scratchRoot, "sheet-wide/sheet.png"),
    outcome: "paired",
    renderer: "pngjs",
  });
  NodeAssert.equal(result.width, 2608);
  NodeAssert.equal(result.height, 126 + 80 + 16);
  const sheet = decode(result.path);
  NodeAssert.equal(sheet.width, 2608);
  NodeAssert.equal(pixelAt(sheet, 16 + 640, 126 + 40)[3], 255);
  NodeAssert.equal(pixelAt(sheet, 1312 + 640, 126 + 40)[3], 255);
});

NodeTest.test("the automatic renderer produces a sheet with the planned canvas size", async () => {
  const before = writeGradient("sheet-auto/before.png", 320, 200, { seed: 2 });
  const after = writeGradient("sheet-auto/after.png", 320, 200, { seed: 5 });
  const result = await composeComparisonSheet({
    beforePath: before,
    afterPath: after,
    outPath: NodePath.join(scratchRoot, "sheet-auto/sheet.png"),
    title: "Auto renderer",
    frameId: "auto--dark",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    dpr: 2,
    tier: "tier1-web-vitest",
    beforeSha: "a".repeat(40),
    afterSha: "b".repeat(40),
    outcome: "paired",
    diffRatio: 0.002,
    changedPixels: 128,
  });
  NodeAssert.ok(["sharp", "pngjs"].includes(result.renderer));
  NodeAssert.equal(result.renderer, sharpAvailable ? "sharp" : "pngjs");
  NodeAssert.equal(result.width, 720);
  NodeAssert.equal(result.height, 342);
  const info = await readPngInfo(result.path);
  NodeAssert.equal(info.width, 720);
  NodeAssert.equal(info.height, 342);
  NodeAssert.equal(result.sha256, await computeFileSha256(result.path));
});

NodeTest.test(
  "the sharp renderer is used when asked for and reports when it cannot load",
  async () => {
    const before = writeGradient("sheet-sharp/before.png", 320, 200, { seed: 2 });
    const after = writeGradient("sheet-sharp/after.png", 320, 200, { seed: 5 });
    const request = {
      beforePath: before,
      afterPath: after,
      outPath: NodePath.join(scratchRoot, "sheet-sharp/sheet.png"),
      title: 'Sharp — <escaped> & "quoted"',
      outcome: "paired",
      renderer: "sharp",
    };
    if (sharpAvailable) {
      const result = await composeComparisonSheet(request);
      NodeAssert.equal(result.renderer, "sharp");
      NodeAssert.equal(result.width, 720);
      NodeAssert.equal(result.height, 342);
    } else {
      await NodeAssert.rejects(
        composeComparisonSheet(request),
        /sharp image library could not be loaded/,
      );
    }
  },
);

NodeTest.test("composeComparisonSheet rejects missing inputs before reading any file", async () => {
  const after = writeGradient("sheet-errors/after.png", 64, 48);
  const outPath = NodePath.join(scratchRoot, "sheet-errors/sheet.png");
  await NodeAssert.rejects(composeComparisonSheet({ outPath, renderer: "pngjs" }), (error) => {
    NodeAssert.ok(error instanceof TypeError);
    NodeAssert.match(error.message, /needs afterPath/);
    return true;
  });
  await NodeAssert.rejects(
    composeComparisonSheet({ afterPath: after, outPath, outcome: "paired", renderer: "pngjs" }),
    /needs beforePath for a paired frame/,
  );
  await NodeAssert.rejects(
    composeComparisonSheet({ afterPath: after, outPath, outcome: "anchored", renderer: "pngjs" }),
    /needs beforePath for a anchored frame/,
  );
  NodeAssert.equal(NodeFS.existsSync(outPath), false);
});

NodeTest.test("a blank capture cannot be turned into a sheet", async () => {
  const flat = writePng("sheet-flat/flat.png", makePng(64, 48, { paint: () => [0, 0, 0, 255] }));
  const varied = writeGradient("sheet-flat/varied.png", 64, 48);
  await NodeAssert.rejects(
    composeComparisonSheet({
      beforePath: varied,
      afterPath: flat,
      outPath: NodePath.join(scratchRoot, "sheet-flat/sheet.png"),
      outcome: "paired",
      renderer: "pngjs",
    }),
    /blank capture/,
  );
});

const SHEET_COPY_BASE = {
  title: "Side Chat Open",
  frameId: "sideChat--dark",
  theme: "dark",
  viewport: { width: 1440, height: 900 },
  dpr: 2,
  tier: "tier1-web-vitest",
  beforeSha: "a".repeat(40),
  afterSha: "b".repeat(40),
};

NodeTest.test("a source-diff sheet keeps its before, anchored and head-only wording", () => {
  const paired = describeSheetCopy({
    ...SHEET_COPY_BASE,
    outcome: "paired",
    diffRatio: 0.0012,
    changedPixels: 6240,
  });
  NodeAssert.equal(paired.singleRevision, false);
  NodeAssert.equal(paired.chipText, "paired");
  NodeAssert.equal(paired.labels.before, "Before (aaaaaaa)");
  NodeAssert.equal(paired.labels.after, "After (bbbbbbb)");
  NodeAssert.equal(paired.banner.headline, "Side Chat Open");
  NodeAssert.equal(
    paired.banner.detail,
    "aaaaaaa → bbbbbbb · dark · 1440×900 @2x · tier1-web-vitest · paired · Δ 0.12% px",
  );

  const anchored = describeSheetCopy({ ...SHEET_COPY_BASE, outcome: "anchored" });
  NodeAssert.equal(
    anchored.labels.before,
    "Before (aaaaaaa) — Not present on base (anchored view)",
  );

  const headOnly = describeSheetCopy({ ...SHEET_COPY_BASE, outcome: "head-only" });
  NodeAssert.equal(headOnly.singleRevision, false);
  NodeAssert.equal(headOnly.chipText, "head-only");
  NodeAssert.equal(headOnly.labels.after, "After (bbbbbbb) — New on head (not present on base)");
  NodeAssert.equal(
    headOnly.banner.detail,
    "aaaaaaa → bbbbbbb · dark · 1440×900 @2x · tier1-web-vitest · head-only",
  );
});

NodeTest.test("a single-revision sheet uses neutral copy instead of head-only wording", () => {
  const copy = describeSheetCopy({
    ...SHEET_COPY_BASE,
    beforeSha: undefined,
    outcome: "head-only",
    diffRatio: 0.5,
    changedPixels: 10,
    singleRevision: true,
  });
  NodeAssert.equal(copy.singleRevision, true);
  NodeAssert.equal(copy.chipText, "captured");
  NodeAssert.equal(copy.labels.after, "Captured (bbbbbbb)");
  NodeAssert.equal(copy.banner.headline, "Side Chat Open");
  NodeAssert.equal(
    copy.banner.detail,
    "Captured (bbbbbbb) · dark · 1440×900 @2x · tier1-web-vitest",
  );
  NodeAssert.ok(!/head-only|Not present on base|New on head|→|Δ/.test(JSON.stringify(copy)));

  const bare = describeSheetCopy({ outcome: "head-only", singleRevision: true });
  NodeAssert.equal(bare.labels.after, "Captured");
  NodeAssert.equal(bare.banner.headline, "Visual comparison");
  NodeAssert.equal(bare.banner.detail, "Captured");
});

NodeTest.test("a sheet is single-revision only with no before capture and no distinct base", () => {
  const beforePath = "scratch/before.png";
  const before = "a".repeat(40);
  const after = "b".repeat(40);
  NodeAssert.equal(isSingleRevisionSheet({ mode: "single-revision", afterSha: after }), true);
  NodeAssert.equal(
    isSingleRevisionSheet({ mode: "single-revision", beforeSha: before, afterSha: after }),
    true,
  );
  NodeAssert.equal(isSingleRevisionSheet({ afterSha: after }), true);
  NodeAssert.equal(isSingleRevisionSheet({ beforeSha: after, afterSha: after }), true);
  NodeAssert.equal(isSingleRevisionSheet({ beforeSha: before, afterSha: after }), false);
  NodeAssert.equal(
    isSingleRevisionSheet({ mode: "source-diff", beforeSha: before, afterSha: after }),
    false,
  );
  NodeAssert.equal(
    isSingleRevisionSheet({ beforePath, mode: "single-revision", beforeSha: before }),
    false,
  );
  NodeAssert.equal(isSingleRevisionSheet({ beforePath, afterSha: after }), false);
});

NodeTest.test("a single-revision sheet composes one capture with no base revision", async () => {
  const after = writeGradient("sheet-single/after.png", 320, 200, { seed: 6 });
  const result = await composeComparisonSheet({
    afterPath: after,
    outPath: NodePath.join(scratchRoot, "sheet-single/sheet.png"),
    title: "Captured frame",
    frameId: "captured--dark",
    theme: "dark",
    viewport: { width: 1440, height: 900 },
    dpr: 2,
    tier: "tier3-preview",
    afterSha: "b".repeat(40),
    outcome: "head-only",
    mode: "single-revision",
    renderer: "pngjs",
  });
  NodeAssert.equal(result.renderer, "pngjs");
  NodeAssert.equal(result.width, 720);
  NodeAssert.equal(result.height, 342);
  const sheet = decode(result.path);
  const source = decode(after);
  NodeAssert.deepEqual(pixelAt(sheet, 20, 30), SHEET_COLORS.headOnly);
  NodeAssert.deepEqual(pixelAt(sheet, 21, 100), SHEET_COLORS.afterHeader);
  NodeAssert.deepEqual(pixelAt(sheet, 16 + 9, 126 + 11), pixelAt(source, 9, 11));
  NodeAssert.deepEqual(pixelAt(sheet, 400, 200), SHEET_COLORS.canvas);
});

NodeTest.test("a legacy equal-SHA capture composes as one capture and keeps its note", async () => {
  const after = writeGradient("sheet-single-legacy/after.png", 320, 200, { seed: 7 });
  const sha = "b".repeat(40);
  const base = {
    afterPath: after,
    title: "Legacy capture",
    frameId: "legacy--dark",
    tier: "tier1-web-vitest",
    beforeSha: sha,
    afterSha: sha,
    outcome: "head-only",
  };
  const plain = await composeComparisonSheet({
    ...base,
    outPath: NodePath.join(scratchRoot, "sheet-single-legacy/plain.png"),
  });
  NodeAssert.equal(plain.renderer, sharpAvailable ? "sharp" : "pngjs");
  NodeAssert.equal(plain.width, 720);
  NodeAssert.equal(plain.height, 342);

  const noted = await composeComparisonSheet({
    ...base,
    outPath: NodePath.join(scratchRoot, "sheet-single-legacy/noted.png"),
    anchorLabel: "Single revision capture",
    renderer: "pngjs",
  });
  NodeAssert.equal(noted.height, 362);
});
