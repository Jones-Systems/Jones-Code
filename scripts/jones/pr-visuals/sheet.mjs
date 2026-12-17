import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import pngjs from "pngjs";

import { readPngInfo } from "./diff.mjs";
import { computeFileSha256, formatDeltaPercent } from "./manifest.mjs";

const { PNG } = pngjs;

export const SHEET_FONT_FAMILY = "DejaVu Sans, Arial, sans-serif";
const MAX_COLUMN_WIDTH = 1280;
const MIN_CANVAS_WIDTH = 720;
const OUTER_PADDING = 16;
const GUTTER = 16;
const COLUMN_GAP = 12;
const BANNER_HEIGHT = 64;
const BANNER_HEIGHT_WITH_NOTE = 84;
const COLUMN_HEADER_HEIGHT = 34;
const AVERAGE_GLYPH_WIDTH_RATIO = 0.62;

const COLORS = Object.freeze({
  canvas: "#0b1220",
  banner: "#1e293b",
  well: "#0f172a",
  border: "#334155",
  text: "#f8fafc",
  muted: "#94a3b8",
  beforeHeader: "#334155",
  anchoredHeader: "#4a3412",
  afterHeader: "#14392b",
});
const OUTCOME_COLORS = Object.freeze({
  paired: "#3b82f6",
  anchored: "#f59e0b",
  "head-only": "#22c55e",
  unchanged: "#64748b",
});

function escapeXml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fitText(text, maxWidth, fontSize) {
  const value = String(text).replace(/\s+/g, " ");
  const maxCharacters = Math.max(4, Math.floor(maxWidth / (fontSize * AVERAGE_GLYPH_WIDTH_RATIO)));
  return value.length > maxCharacters ? `${value.slice(0, maxCharacters - 1)}…` : value;
}

function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

/**
 * Both renderers draw from this geometry. One shared scale keeps the two
 * columns in proportion, and each column keeps its own aspect ratio.
 */
export function computeSheetLayout({ before, after, hasAnchorNote = false }) {
  const sources = before ? [before, after] : [after];
  const widest = Math.max(...sources.map((source) => source.width));
  const scale = Math.min(1, MAX_COLUMN_WIDTH / widest);
  const scaled = (source) => ({
    width: Math.max(1, Math.round(source.width * scale)),
    height: Math.max(1, Math.round(source.height * scale)),
  });
  const bannerHeight = hasAnchorNote ? BANNER_HEIGHT_WITH_NOTE : BANNER_HEIGHT;
  const headerY = OUTER_PADDING + bannerHeight + COLUMN_GAP;
  const imageY = headerY + COLUMN_HEADER_HEIGHT;

  const columns = [];
  let cursorX = OUTER_PADDING;
  if (before) {
    const size = scaled(before);
    columns.push({ role: "before", x: cursorX, ...size });
    cursorX += size.width + GUTTER;
  }
  const afterSize = scaled(after);
  columns.push({ role: "after", x: cursorX, ...afterSize });
  cursorX += afterSize.width;

  const contentHeight = Math.max(...columns.map((column) => column.height));
  return {
    scale,
    bannerHeight,
    headerY,
    imageY,
    contentHeight,
    columns,
    canvas: {
      width: Math.max(MIN_CANVAS_WIDTH, cursorX + OUTER_PADDING),
      height: imageY + contentHeight + OUTER_PADDING,
    },
  };
}

function bannerLines({
  title,
  frameId,
  theme,
  viewport,
  dpr,
  tier,
  beforeSha,
  afterSha,
  outcome,
  diffRatio,
  changedPixels,
  singleRevision = false,
}) {
  const delta = singleRevision ? null : formatDeltaPercent({ changedPixels, diffRatio });
  let revisions = null;
  if (singleRevision) {
    revisions = afterSha ? `Captured (${String(afterSha).slice(0, 7)})` : "Captured";
  } else if (beforeSha && afterSha) {
    revisions = `${String(beforeSha).slice(0, 7)} → ${String(afterSha).slice(0, 7)}`;
  }
  const size = viewport ? `${viewport.width}×${viewport.height}` : null;
  const parts = [
    revisions,
    theme,
    size && dpr ? `${size} @${dpr}x` : size,
    tier,
    // "head-only" only means something relative to a base capture.
    singleRevision ? null : outcome,
    delta ? `${delta} px` : null,
  ].filter(Boolean);
  return {
    headline: String(title ?? frameId ?? "Visual comparison"),
    detail: parts.join(" · "),
    frameId,
  };
}

function columnLabel({ role, outcome, beforeSha, afterSha, singleRevision = false }) {
  if (singleRevision) {
    const captured = String(afterSha ?? "").slice(0, 7);
    return captured === "" ? "Captured" : `Captured (${captured})`;
  }
  if (role === "before") {
    const base = `Before (${String(beforeSha ?? "").slice(0, 7)})`;
    return outcome === "anchored" ? `${base} — Not present on base (anchored view)` : base;
  }
  const base = `After (${String(afterSha ?? "").slice(0, 7)})`;
  return outcome === "head-only" ? `${base} — New on head (not present on base)` : base;
}

/**
 * A sheet with no before capture and no base revision (the explicit
 * single-revision mode, no recorded base SHA, or the same SHA on both sides)
 * is a lone capture, not a comparison, so it gets neutral copy instead of
 * "head-only" or "Not present on base".
 */
export function isSingleRevisionSheet({ beforePath, mode, beforeSha, afterSha } = {}) {
  const hasBefore = typeof beforePath === "string" && beforePath.length > 0;
  if (hasBefore) return false;
  if (mode === "single-revision" || !beforeSha) return true;
  return Boolean(afterSha) && beforeSha === afterSha;
}

/** The text a sheet shows, kept pure so tests can check it without reading pixels. */
export function describeSheetCopy({
  title,
  frameId,
  theme,
  viewport,
  dpr,
  tier,
  beforeSha,
  afterSha,
  outcome = "paired",
  diffRatio,
  changedPixels,
  singleRevision = false,
}) {
  const headOnly = outcome === "head-only";
  return {
    singleRevision,
    chipText: singleRevision ? "captured" : String(outcome),
    banner: bannerLines({
      title,
      frameId,
      theme,
      viewport,
      dpr,
      tier,
      beforeSha,
      afterSha,
      outcome,
      diffRatio: headOnly ? undefined : diffRatio,
      changedPixels: headOnly ? undefined : changedPixels,
      singleRevision,
    }),
    labels: {
      before: columnLabel({ role: "before", outcome, beforeSha, afterSha, singleRevision }),
      after: columnLabel({ role: "after", outcome, beforeSha, afterSha, singleRevision }),
    },
  };
}

function chromeSvg({ layout, banner, outcome, chipText, anchorLabel, labels }) {
  const { canvas, bannerHeight, headerY, imageY, contentHeight, columns } = layout;
  const chipWidth = chipText.length * 9 + 22;
  const chipX = canvas.width - OUTER_PADDING - chipWidth - 14;
  const textWidth = chipX - OUTER_PADDING - 28;
  const parts = [
    `<rect width="${canvas.width}" height="${canvas.height}" fill="${COLORS.canvas}"/>`,
    `<rect x="${OUTER_PADDING}" y="${OUTER_PADDING}" width="${canvas.width - OUTER_PADDING * 2}" height="${bannerHeight}" rx="8" fill="${COLORS.banner}"/>`,
    `<text x="${OUTER_PADDING + 14}" y="${OUTER_PADDING + 26}" font-family="${SHEET_FONT_FAMILY}" font-size="18" font-weight="700" fill="${COLORS.text}">${escapeXml(fitText(banner.headline, textWidth, 18))}</text>`,
    `<text x="${OUTER_PADDING + 14}" y="${OUTER_PADDING + 48}" font-family="${SHEET_FONT_FAMILY}" font-size="13" fill="${COLORS.muted}">${escapeXml(fitText(banner.detail, textWidth, 13))}</text>`,
    `<rect x="${chipX}" y="${OUTER_PADDING + 12}" width="${chipWidth}" height="26" rx="13" fill="${OUTCOME_COLORS[outcome] ?? OUTCOME_COLORS.paired}"/>`,
    `<text x="${chipX + chipWidth / 2}" y="${OUTER_PADDING + 30}" text-anchor="middle" font-family="${SHEET_FONT_FAMILY}" font-size="13" font-weight="700" fill="#0b1220">${escapeXml(chipText)}</text>`,
  ];
  if (anchorLabel) {
    parts.push(
      `<text x="${OUTER_PADDING + 14}" y="${OUTER_PADDING + 70}" font-family="${SHEET_FONT_FAMILY}" font-size="12" fill="${COLORS.muted}">${escapeXml(fitText(`Anchor: ${anchorLabel}`, canvas.width - OUTER_PADDING * 2 - 28, 12))}</text>`,
    );
  }
  for (const column of columns) {
    const headerFill =
      column.role === "after"
        ? COLORS.afterHeader
        : outcome === "anchored"
          ? COLORS.anchoredHeader
          : COLORS.beforeHeader;
    parts.push(
      `<rect x="${column.x}" y="${headerY}" width="${column.width}" height="${COLUMN_HEADER_HEIGHT}" rx="6" fill="${headerFill}"/>`,
      `<text x="${column.x + 12}" y="${headerY + 22}" font-family="${SHEET_FONT_FAMILY}" font-size="14" font-weight="700" fill="${COLORS.text}">${escapeXml(fitText(labels[column.role], column.width - 24, 14))}</text>`,
      `<rect x="${column.x - 1}" y="${imageY - 1}" width="${column.width + 2}" height="${contentHeight + 2}" fill="${COLORS.well}" stroke="${COLORS.border}" stroke-width="2"/>`,
    );
  }
  return `<svg width="${canvas.width}" height="${canvas.height}" xmlns="http://www.w3.org/2000/svg">${parts.join("")}</svg>`;
}

async function composeWithSharp({ sharp, layout, svg, imagePaths, outPath }) {
  const composites = [{ input: Buffer.from(svg), top: 0, left: 0 }];
  for (const column of layout.columns) {
    const source = imagePaths[column.role];
    const input = await sharp(source)
      .resize(column.width, column.height, { fit: "fill", kernel: "lanczos3" })
      .png()
      .toBuffer();
    composites.push({ input, top: layout.imageY, left: column.x });
  }
  await sharp({
    create: {
      width: layout.canvas.width,
      height: layout.canvas.height,
      channels: 4,
      background: COLORS.canvas,
    },
  })
    .composite(composites)
    .png({ compressionLevel: 9 })
    .toFile(outPath);
}

function boxScale(source, width, height) {
  if (source.width === width && source.height === height) return source.data;
  const output = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sourceTop = Math.floor((y * source.height) / height);
    const sourceBottom = Math.max(sourceTop + 1, Math.floor(((y + 1) * source.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sourceLeft = Math.floor((x * source.width) / width);
      const sourceRight = Math.max(sourceLeft + 1, Math.floor(((x + 1) * source.width) / width));
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      let count = 0;
      for (let sy = sourceTop; sy < sourceBottom; sy += 1) {
        for (let sx = sourceLeft; sx < sourceRight; sx += 1) {
          const offset = (sy * source.width + sx) * 4;
          red += source.data[offset];
          green += source.data[offset + 1];
          blue += source.data[offset + 2];
          alpha += source.data[offset + 3];
          count += 1;
        }
      }
      const target = (y * width + x) * 4;
      output[target] = Math.round(red / count);
      output[target + 1] = Math.round(green / count);
      output[target + 2] = Math.round(blue / count);
      output[target + 3] = Math.round(alpha / count);
    }
  }
  return output;
}

function fillRect(canvas, { x, y, width, height }, color) {
  const rgb = hexToRgb(color);
  for (let row = Math.max(0, y); row < Math.min(canvas.height, y + height); row += 1) {
    for (let column = Math.max(0, x); column < Math.min(canvas.width, x + width); column += 1) {
      const offset = (row * canvas.width + column) * 4;
      canvas.data[offset] = rgb.r;
      canvas.data[offset + 1] = rgb.g;
      canvas.data[offset + 2] = rgb.b;
      canvas.data[offset + 3] = 255;
    }
  }
}

/**
 * Text-free stitching for platforms where sharp cannot load: banner, outcome
 * stripe and column headers are plain color bands, and the provenance text
 * stays in the manifest and the PR block.
 */
async function composeWithPngjs({ layout, outcome, images, outPath }) {
  const canvas = new PNG({ width: layout.canvas.width, height: layout.canvas.height });
  fillRect(canvas, { x: 0, y: 0, width: canvas.width, height: canvas.height }, COLORS.canvas);
  fillRect(
    canvas,
    {
      x: OUTER_PADDING,
      y: OUTER_PADDING,
      width: canvas.width - OUTER_PADDING * 2,
      height: layout.bannerHeight,
    },
    COLORS.banner,
  );
  fillRect(
    canvas,
    { x: OUTER_PADDING, y: OUTER_PADDING, width: 10, height: layout.bannerHeight },
    OUTCOME_COLORS[outcome] ?? OUTCOME_COLORS.paired,
  );
  for (const column of layout.columns) {
    const headerColor =
      column.role === "after"
        ? COLORS.afterHeader
        : outcome === "anchored"
          ? COLORS.anchoredHeader
          : COLORS.beforeHeader;
    fillRect(
      canvas,
      { x: column.x, y: layout.headerY, width: column.width, height: COLUMN_HEADER_HEIGHT },
      headerColor,
    );
    fillRect(
      canvas,
      {
        x: column.x - 1,
        y: layout.imageY - 1,
        width: column.width + 2,
        height: layout.contentHeight + 2,
      },
      COLORS.border,
    );
    fillRect(
      canvas,
      { x: column.x, y: layout.imageY, width: column.width, height: layout.contentHeight },
      COLORS.well,
    );
    const scaled = boxScale(images[column.role], column.width, column.height);
    for (let row = 0; row < column.height; row += 1) {
      const sourceStart = row * column.width * 4;
      const targetStart = ((layout.imageY + row) * canvas.width + column.x) * 4;
      scaled.copy(canvas.data, targetStart, sourceStart, sourceStart + column.width * 4);
    }
  }
  await NodeFSP.writeFile(outPath, PNG.sync.write(canvas));
}

async function loadSharp() {
  try {
    const loaded = await import("sharp");
    return loaded.default ?? loaded;
  } catch {
    return null;
  }
}

/**
 * Composes the labelled side-by-side sheet a reviewer sees first. `renderer`
 * is "auto" (sharp, then pngjs if sharp cannot load), "sharp" or "pngjs".
 */
export async function composeComparisonSheet({
  beforePath,
  afterPath,
  outPath,
  title,
  frameId,
  theme,
  viewport,
  dpr,
  tier,
  beforeSha,
  afterSha,
  outcome = "paired",
  anchorLabel,
  diffRatio,
  changedPixels,
  mode,
  renderer = "auto",
}) {
  if (typeof afterPath !== "string" || afterPath.length === 0) {
    throw new TypeError("composeComparisonSheet needs afterPath.");
  }
  const headOnly = outcome === "head-only";
  if (!headOnly && (typeof beforePath !== "string" || beforePath.length === 0)) {
    throw new TypeError(`composeComparisonSheet needs beforePath for a ${outcome} frame.`);
  }

  const images = { after: await readPngInfo(afterPath) };
  const imagePaths = { after: afterPath };
  if (!headOnly) {
    images.before = await readPngInfo(beforePath);
    imagePaths.before = beforePath;
  }

  const note = outcome === "anchored" || headOnly ? anchorLabel : undefined;
  const layout = computeSheetLayout({
    before: images.before,
    after: images.after,
    hasAnchorNote: Boolean(note),
  });
  const copy = describeSheetCopy({
    title,
    frameId,
    theme,
    viewport,
    dpr,
    tier,
    beforeSha,
    afterSha,
    outcome,
    diffRatio,
    changedPixels,
    singleRevision: isSingleRevisionSheet({ beforePath, mode, beforeSha, afterSha }),
  });
  const svg = chromeSvg({
    layout,
    banner: copy.banner,
    outcome,
    chipText: copy.chipText,
    anchorLabel: note,
    labels: copy.labels,
  });

  await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
  const sharp = renderer === "pngjs" ? null : await loadSharp();
  if (renderer === "sharp" && sharp === null) {
    throw new Error("The sharp image library could not be loaded on this platform.");
  }
  let usedRenderer;
  if (sharp !== null) {
    await composeWithSharp({ sharp, layout, svg, imagePaths, outPath });
    usedRenderer = "sharp";
  } else {
    await composeWithPngjs({ layout, outcome, images, outPath });
    usedRenderer = "pngjs";
  }

  const info = await readPngInfo(outPath);
  return {
    path: outPath,
    sha256: await computeFileSha256(outPath),
    bytes: info.bytes,
    width: info.width,
    height: info.height,
    renderer: usedRenderer,
  };
}
