/** The standalone gateway inlines these functions; keep them free of module captures. */

export function isStreamSizePath(path: string): boolean {
  return /^\/vendor\/serve-sim\/helper\/[^/]+\/stream-settings$/.test(path);
}

/**
 * The hub's PATCH also sets frame rates, quality and bitrate for every viewer. Only its two
 * known video sizes pass, rebuilt so that nothing else in the client's body reaches the hub.
 */
export function streamSizeBody(body: string): string | null {
  if (body.length > 64) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "maxDimension") return null;
    const { maxDimension } = value as { maxDimension: unknown };
    return maxDimension === 0 || maxDimension === 1280 ? JSON.stringify({ maxDimension }) : null;
  } catch {
    return null;
  }
}
