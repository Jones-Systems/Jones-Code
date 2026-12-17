export interface ImageView {
  readonly width: number;
  readonly height: number;
  readonly zoom: number;
  readonly fit: number;
}

export function imageFit({
  naturalSize,
  viewerSize,
  panelSize,
  layout,
  mimeType,
  maxHeight,
}: {
  readonly naturalSize: { readonly width: number; readonly height: number };
  readonly viewerSize: { readonly width: number; readonly height: number };
  readonly panelSize: { readonly width: number; readonly height: number };
  readonly layout: "dialog" | "panel";
  readonly mimeType: string | undefined;
  readonly maxHeight: number;
}): number {
  // Preserve lossless SVG upscaling while respecting the actual panel bounds.
  return Math.max(
    0,
    Math.min(
      mimeType === "image/svg+xml" ? Infinity : 1,
      (layout === "panel"
        ? panelSize.width
        : viewerSize.width * 0.92 - (viewerSize.width >= 640 ? 96 : 0)) / (naturalSize.width || 1),
      (layout === "panel" ? panelSize.height : maxHeight) / (naturalSize.height || 1),
    ),
  );
}

export function clampImageZoom(value: number, fit: number): number {
  return Math.min(Math.max(8, 1 / (fit || 1)), Math.max(0.6, value));
}

export interface ImageZoomSizing {
  readonly viewerSize: { readonly width: number; readonly height: number };
  readonly panelSize: { readonly width: number; readonly height: number };
  readonly layout: "dialog" | "panel";
}

export function shouldResetImageZoom(previous: ImageZoomSizing, next: ImageZoomSizing): boolean {
  if (previous.layout !== next.layout || previous.viewerSize !== next.viewerSize) return true;
  if (
    previous.panelSize === next.panelSize ||
    (previous.panelSize.width === next.panelSize.width &&
      previous.panelSize.height === next.panelSize.height)
  ) {
    return false;
  }
  // The first ResizeObserver delivery completes initial panel measurement rather than resizing
  // an already-fitted panel, so keep any zoom interaction that happened while fit was pending.
  return previous.panelSize.width > 0 && previous.panelSize.height > 0;
}
