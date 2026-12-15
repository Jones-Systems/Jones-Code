import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import pngjs from "pngjs";

const { PNG } = pngjs;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CANVAS_PIXELS = 64_000_000;
const CHANGED_COLOR = Object.freeze({ r: 255, g: 45, b: 120 });
const BOUNDS_COLOR = Object.freeze({ r: 56, g: 189, b: 248 });
const BOUNDS_PADDING = 6;
const BOUNDS_THICKNESS = 3;
const OUTSIDE_COLOR = Object.freeze({ r: 24, g: 24, b: 27 });

export class PngReadError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "PngReadError";
  }
}

/**
 * True when every pixel of a decoded PNG has the same RGBA value. A flat
 * capture is a blank page, not evidence.
 */
export function isFlatColor(png) {
  const { data, width, height } = png;
  const pixelCount = width * height;
  if (pixelCount === 0) return true;
  const first = data.readUInt32LE(0);
  for (let offset = 4; offset < pixelCount * 4; offset += 4) {
    if (data.readUInt32LE(offset) !== first) return false;
  }
  return true;
}

export async function readPngInfo(filePath, { allowFlat = false } = {}) {
  let buffer;
  try {
    buffer = await NodeFSP.readFile(filePath);
  } catch (error) {
    throw new PngReadError(`Could not read ${filePath}.`, { cause: error });
  }
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PngReadError(`${filePath} is not a PNG file: the signature is wrong.`);
  }
  let decoded;
  try {
    decoded = PNG.sync.read(buffer);
  } catch (error) {
    throw new PngReadError(`${filePath} is not a decodable PNG.`, { cause: error });
  }
  if (!(decoded.width > 0) || !(decoded.height > 0)) {
    throw new PngReadError(`${filePath} has no pixels (${decoded.width}x${decoded.height}).`);
  }
  if (!allowFlat && isFlatColor(decoded)) {
    throw new PngReadError(`${filePath} is a single flat color, so it is a blank capture.`);
  }
  return { width: decoded.width, height: decoded.height, data: decoded.data, bytes: buffer.length };
}

function pixelsDiffer(left, leftOffset, right, rightOffset, tolerance) {
  for (let channel = 0; channel < 4; channel += 1) {
    if (Math.abs(left[leftOffset + channel] - right[rightOffset + channel]) > tolerance)
      return true;
  }
  return false;
}

function drawBounds(png, bounds) {
  const left = Math.max(0, bounds.minX - BOUNDS_PADDING);
  const top = Math.max(0, bounds.minY - BOUNDS_PADDING);
  const right = Math.min(png.width - 1, bounds.maxX + BOUNDS_PADDING);
  const bottom = Math.min(png.height - 1, bounds.maxY + BOUNDS_PADDING);
  const paint = (x, y) => {
    const offset = (y * png.width + x) * 4;
    png.data[offset] = BOUNDS_COLOR.r;
    png.data[offset + 1] = BOUNDS_COLOR.g;
    png.data[offset + 2] = BOUNDS_COLOR.b;
    png.data[offset + 3] = 255;
  };
  for (let inset = 0; inset < BOUNDS_THICKNESS; inset += 1) {
    for (let x = left + inset; x <= right - inset; x += 1) {
      paint(x, top + inset);
      paint(x, bottom - inset);
    }
    for (let y = top + inset; y <= bottom - inset; y += 1) {
      paint(left + inset, y);
      paint(right - inset, y);
    }
  }
}

function renderDiffOverlay({ after, width, height, changedMask, bounds }) {
  const overlay = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4;
      let red;
      let green;
      let blue;
      if (changedMask[y * width + x] === 1) {
        red = CHANGED_COLOR.r;
        green = CHANGED_COLOR.g;
        blue = CHANGED_COLOR.b;
      } else if (x < after.width && y < after.height) {
        const source = (y * after.width + x) * 4;
        const gray = Math.round(
          0.299 * after.data[source] +
            0.587 * after.data[source + 1] +
            0.114 * after.data[source + 2],
        );
        const dimmed = Math.round(gray * 0.4);
        red = dimmed;
        green = dimmed;
        blue = dimmed;
      } else {
        red = OUTSIDE_COLOR.r;
        green = OUTSIDE_COLOR.g;
        blue = OUTSIDE_COLOR.b;
      }
      overlay.data[target] = red;
      overlay.data[target + 1] = green;
      overlay.data[target + 2] = blue;
      overlay.data[target + 3] = 255;
    }
  }
  if (bounds !== null) drawBounds(overlay, bounds);
  return PNG.sync.write(overlay);
}

/**
 * Compares two PNG files on the union of their canvases. A pixel outside
 * either image counts as changed, so a size change is never reported as
 * identical. With `diffOutPath`, writes a magenta overlay when pixels differ.
 */
export async function comparePngFiles(beforePath, afterPath, diffOutPath, options = {}) {
  const { channelTolerance = 0, allowFlat = false } = options;
  const before = await readPngInfo(beforePath, { allowFlat });
  const after = await readPngInfo(afterPath, { allowFlat });

  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  if (width * height > MAX_CANVAS_PIXELS) {
    throw new PngReadError(
      `The comparison canvas ${width}x${height} exceeds the ${MAX_CANVAS_PIXELS} pixel limit.`,
    );
  }

  const wantsOverlay = typeof diffOutPath === "string" && diffOutPath.length > 0;
  const changedMask = wantsOverlay ? new Uint8Array(width * height) : null;
  let changedPixels = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inBefore = x < before.width && y < before.height;
      const inAfter = x < after.width && y < after.height;
      const differs =
        inBefore && inAfter
          ? pixelsDiffer(
              before.data,
              (y * before.width + x) * 4,
              after.data,
              (y * after.width + x) * 4,
              channelTolerance,
            )
          : true;
      if (!differs) continue;
      changedPixels += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (changedMask !== null) changedMask[y * width + x] = 1;
    }
  }

  const totalPixels = width * height;
  const bounds = changedPixels > 0 ? { minX, minY, maxX, maxY } : null;
  let diffWritten = false;
  if (wantsOverlay && changedPixels > 0) {
    await NodeFSP.mkdir(NodePath.dirname(diffOutPath), { recursive: true });
    await NodeFSP.writeFile(
      diffOutPath,
      renderDiffOverlay({ after, width, height, changedMask, bounds }),
    );
    diffWritten = true;
  }

  return {
    changedPixels,
    totalPixels,
    diffRatio: changedPixels / totalPixels,
    dimensionsChanged: before.width !== after.width || before.height !== after.height,
    beforeWidth: before.width,
    beforeHeight: before.height,
    afterWidth: after.width,
    afterHeight: after.height,
    bounds,
    diffWritten,
  };
}
