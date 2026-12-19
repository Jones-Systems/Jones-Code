import {
  clampImageZoom,
  imageFit,
  shouldResetImageZoom,
  type ImageView,
} from "~/jones/filePreview/imageView";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { observeResize } from "~/lib/observeResize";
import {
  createContext,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import {
  onWindowControlsOverlayGeometryChange,
  windowControlsOverlayHeight,
} from "../../lib/windowControlsOverlay";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { AttachmentImage } from "../media/AttachmentImage";
import { useGT } from "gt-react";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { isPressMove } from "~/lib/pressPointer";

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 8;

// Subtract the caption strip, matching dialog CSS's --native-titlebar-height.
function readViewerSize(view: Window) {
  return { width: view.innerWidth, height: view.innerHeight - windowControlsOverlayHeight(view) };
}

const viewerSizes = new WeakMap<Window, ReturnType<typeof readViewerSize>>();

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function getViewerSize(view: Window) {
  const next = readViewerSize(view);
  const viewerSize = viewerSizes.get(view);
  if (next.width === viewerSize?.width && next.height === viewerSize.height) return viewerSize;
  viewerSizes.set(view, next);
  return next;
}

function subscribeViewerSize(view: Window, onChange: () => void) {
  view.addEventListener("resize", onChange);
  // Fullscreen caption-strip changes may not emit resize.
  const stopOverlayListener = onWindowControlsOverlayGeometryChange(onChange, view);
  return () => {
    view.removeEventListener("resize", onChange);
    stopOverlayListener();
  };
}

/** The shown image's natural size, for an overlay drawn in its pixel space. */
export const ZoomableImageNaturalSize = createContext({ width: 0, height: 0 });

export interface ZoomableImageHandle {
  pan: (key: string) => boolean;
  zoomTo: (value: number) => void;
  actualSize: () => void;
}

export function ZoomableImage({
  src,
  name,
  mimeType,
  onError,
  onDecodeError,
  onImageLoad,
  allowLargeFile = false,
  overlay,
  ref,
  layout = "dialog",
  controls = true,
  renderLayout,
}: {
  src: string;
  name: string;
  mimeType?: string | undefined;
  onError: () => void;
  /** A decode failure with its cause, so a size refusal can offer to load the file anyway. */
  onDecodeError?: ((cause: unknown) => void) | undefined;
  /** The loaded element, for callers that need the URL the browser actually displayed. */
  onImageLoad?: ((image: HTMLImageElement) => void) | undefined;
  allowLargeFile?: boolean | undefined;
  /** Covers the image at its fitted size; zoom and pan are off while it is shown. */
  overlay?: ReactNode;
  ref?: Ref<ZoomableImageHandle>;
  layout?: "dialog" | "panel";
  controls?: boolean;
  renderLayout?: ((content: ReactNode, view: ImageView) => ReactNode) | undefined;
}) {
  const gt = useGT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const view = useOwnerWindow();
  const viewerSize = useSyncExternalStore(
    (onChange) => subscribeViewerSize(view, onChange),
    () => getViewerSize(view),
  );
  const [zoomState, setZoom] = useState(1);
  const zoom = overlay ? 1 : zoomState;
  // A resized viewer refits the image.
  const [zoomViewerSize, setZoomViewerSize] = useState(viewerSize);
  if (zoomViewerSize !== viewerSize) {
    setZoomViewerSize(viewerSize);
    setZoom(1);
  }
  const dragRef = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  // Safari reports a pinch as gesture events with a cumulative scale.
  const gestureScaleRef = useRef(1);
  const [dragging, setDragging] = useState(false);
  // In short windows, move the image down to make room for the toolbar without shrinking it as much.
  const toolbarSpace = overlay && viewerSize.width < 768 ? 128 : 0;
  const availableHeight = viewerSize.height - 160 - toolbarSpace;
  const toolbarOffset = Math.min(toolbarSpace, Math.max(0, 100 - availableHeight));
  const fittedHeight = Math.min(viewerSize.height * 0.86, availableHeight + toolbarOffset);
  const maxHeight = Math.max(1, fittedHeight);
  const fit = imageFit({ naturalSize, viewerSize, panelSize, layout, mimeType, maxHeight });
  const width = naturalSize.width * fit * zoom;
  const height = naturalSize.height * fit * zoom;
  const panelFitPending =
    layout === "panel" &&
    (naturalSize.width === 0 || panelSize.width === 0 || panelSize.height === 0);

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const previous = zoom;
    const clamped = clampImageZoom(next, fit);
    if (!viewport || previous === clamped) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / previous;
    const anchorY = (viewport.scrollTop + y) / previous;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    // Lay out the new image size before restoring the pointer's scroll anchor.
    flushSync(() => {
      setZoom(clamped);
      setPercentInput(String(Math.round(clamped * 100)));
    });
    const resized = viewport.getBoundingClientRect();
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left);
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top);
  };

  const controller: ZoomableImageHandle = {
    zoomTo: (value) => changeZoom(value),
    actualSize: () => changeZoom(1 / (fit || 1)),
    pan(key) {
      const viewport = viewportRef.current;
      if (!viewport || zoom <= 1) return false;
      // A vertical scrollbar alone must not swallow gallery navigation.
      if (
        (key === "ArrowLeft" || key === "ArrowRight") &&
        viewport.scrollWidth <= viewport.offsetWidth
      )
        return false;
      switch (key) {
        case "ArrowLeft":
          viewport.scrollLeft -= 40;
          break;
        case "ArrowRight":
          viewport.scrollLeft += 40;
          break;
        case "ArrowUp":
          viewport.scrollTop -= 40;
          break;
        case "ArrowDown":
          viewport.scrollTop += 40;
          break;
        default:
          return false;
      }
      return true;
    },
  };
  useImperativeHandle(ref, () => controller);

  const attachSizing = (sizing: HTMLDivElement | null) => {
    if (!sizing || layout !== "panel") return;
    return observeResize(sizing, ([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setPanelSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    });
  };

  const stepZoom = (direction: number) =>
    changeZoom((Math.round(zoom * 100) + direction * 10) / 100);
  const cycleZoom = (point?: { x: number; y: number }) =>
    changeZoom(zoom >= 1.5 ? 1 : (Math.round(zoom * 100) + 10) / 100, point);
  const commitPercent = () => {
    const value = Number(percentInput.trim());
    if (
      percentInput.trim() &&
      Number.isFinite(value) &&
      value >= MIN_ZOOM * 100 &&
      value <= MAX_ZOOM * 100
    ) {
      changeZoom(value / 100);
      setPercentInput(String(Math.round(value)));
    } else {
      setPercentInput(String(Math.round(zoom * 100)));
    }
  };

  const attachViewport = (viewport: HTMLDivElement | null) => {
    viewportRef.current = viewport;
    if (!viewport) return;
    setMounted(true);
    // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow scrolling.
    // React's onWheel is passive and cannot stop the browser's own page zoom.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoom * Math.exp(-delta * 0.01), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    const gesture = (event: Event) => {
      event.preventDefault();
      const scale = (event as Event & { scale?: number }).scale;
      if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) return;
      if (event.type === "gesturechange") changeZoom(zoom * (scale / gestureScaleRef.current));
      gestureScaleRef.current = scale;
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    viewport.addEventListener("gesturestart", gesture, { passive: false });
    viewport.addEventListener("gesturechange", gesture, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("gesturestart", gesture);
      viewport.removeEventListener("gesturechange", gesture);
      viewportRef.current = null;
    };
  };

  const content = (
    <div
      className={
        layout === "panel"
          ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          : "min-w-0 max-w-[var(--media-width)]"
      }
      style={layout === "panel" ? undefined : { marginTop: toolbarOffset }}
    >
      {layout === "panel" && controls && (
        <div
          role="toolbar"
          aria-label="Image zoom"
          className="mb-2 flex shrink-0 justify-end gap-1 text-sm"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Button
            type="button"
            aria-label="Zoom out"
            variant="outline"
            size="compact"
            onClick={() => stepZoom(-1)}
          >
            −
          </Button>
          <label className="flex items-center gap-1">
            <Input
              size="compact"
              font="mono"
              nativeInput
              aria-label="Zoom percentage"
              inputMode="decimal"
              className="w-16"
              value={percentInput}
              onChange={(event) => setPercentInput(event.target.value)}
              onBlur={commitPercent}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitPercent();
                }
              }}
            />
            <span aria-hidden="true">%</span>
          </label>
          <Button
            type="button"
            aria-label="Zoom in"
            variant="outline"
            size="compact"
            onClick={() => stepZoom(1)}
          >
            +
          </Button>
          <Button
            type="button"
            aria-label="Reset zoom to 100%"
            variant="outline"
            size="compact"
            onClick={() => changeZoom(1)}
          >
            100%
          </Button>
        </div>
      )}
      <div
        ref={attachViewport}
        role="region"
        aria-label={gt`${{ name }}, zoomable image`}
        aria-description={gt`Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.`}
        tabIndex={0}
        className="max-w-[var(--media-width)] overflow-auto overscroll-contain rounded-lg bg-background shadow-2xl ring-1 ring-border/70 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
        style={{
          width: width || undefined,
          height: height || undefined,
          maxHeight,
          cursor: zoom > 1 ? (dragging ? "grabbing" : "grab") : "zoom-in",
        }}
        onClick={(event) => {
          // Pointer capture emits a click after dragging; preserve zoom.
          if (suppressClickRef.current || event.detail > 1) return;
          changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!event.repeat) changeZoom(zoom > 1 ? 1 : 2);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            changeZoom(zoom * 1.5);
          } else if (event.key === "-") {
            event.preventDefault();
            changeZoom(zoom / 1.5);
          } else if (event.key === "0") {
            event.preventDefault();
            changeZoom(1);
          }
        }}
        onPointerDown={(event) => {
          if (dragRef.current) return;
          suppressClickRef.current = false;
          if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
          const viewport = event.currentTarget;
          const bounds = viewport.getBoundingClientRect();
          if (
            event.clientX - bounds.left >= viewport.clientWidth ||
            event.clientY - bounds.top >= viewport.clientHeight
          )
            return;
          dragRef.current = {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          };
          viewport.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || !isPressMove(drag, event)) return;
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
            suppressClickRef.current = true;
          }
          event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
          event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          dragRef.current = null;
          setDragging(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <div
          ref={attachViewport}
          role="region"
          aria-label={`${name}, zoomable image`}
          aria-description="Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to cycle zoom, plus or minus to zoom, and 0 to fit."
          tabIndex={0}
          className={`${layout === "panel" ? "absolute inset-0 min-h-0 min-w-0" : "max-w-[var(--media-width)]"} overflow-auto overscroll-contain rounded-lg bg-background shadow-2xl ring-1 ring-border/70 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring`}
          style={{
            width: layout === "panel" ? undefined : width || undefined,
            height: layout === "panel" ? undefined : height || undefined,
            maxHeight: layout === "panel" ? undefined : maxHeight,
            cursor: dragging ? "grabbing" : zoom >= 1.5 ? "zoom-out" : "zoom-in",
          }}
          onClick={(event) => {
            // Pointer capture also produces a click after dragging; leave the image zoomed.
            if (suppressClickRef.current) return;
            cycleZoom({ x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              if (!event.repeat) cycleZoom();
            } else if (event.key === "+" || event.key === "=") {
              event.preventDefault();
              stepZoom(1);
            } else if (event.key === "-") {
              event.preventDefault();
              stepZoom(-1);
            } else if (layout === "panel" && controller.pan(event.key)) {
              event.preventDefault();
            } else if (event.key === "0") {
              event.preventDefault();
              changeZoom(1);
            }
          }}
          onPointerDown={(event) => {
            if (dragRef.current) return;
            suppressClickRef.current = false;
            if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
            const viewport = event.currentTarget;
            const bounds = viewport.getBoundingClientRect();
            if (
              event.clientX - bounds.left >= viewport.clientWidth ||
              event.clientY - bounds.top >= viewport.clientHeight
            )
              return;
            dragRef.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              left: viewport.scrollLeft,
              top: viewport.scrollTop,
            };
            viewport.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
              suppressClickRef.current = true;
              setDragging(true);
            }
            event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
            event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
          }}
          onPointerUp={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
            dragRef.current = null;
            setDragging(false);
          }}
          onLostPointerCapture={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            dragRef.current = null;
            setDragging(false);
          }}
        >
          <div style={layout === "panel" ? { minHeight: "100%", display: "flex" } : undefined}>
            <AttachmentImage
              ref={cancelDetachedImage}
              name={name}
              mimeType={mimeType}
              // A discarded render never attaches the ref that cancels the download.
              src={mounted ? src : undefined}
              allowLargeFile={allowLargeFile}
              alt={name}
              draggable={false}
              className="block max-w-none select-none"
              style={
                panelFitPending
                  ? { maxWidth: "100%", maxHeight, visibility: "hidden" }
                  : naturalSize.width
                    ? {
                        width,
                        height,
                        flexShrink: 0,
                        margin: layout === "panel" ? "auto" : undefined,
                      }
                    : { maxWidth: "var(--media-width)", maxHeight }
              }
              onLoad={(event) => {
                setNaturalSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
                onImageLoad?.(event.currentTarget);
              }}
              onError={onError}
              {...(onDecodeError ? { onDecodeError } : {})}
            />
          </div>
        </div>
      </div>
      <span className="sr-only" aria-live="polite">
        {gt`${{ percent: Math.round(zoom * 100) }}% zoom`}
      </span>
      {overlay && naturalSize.width ? (
        <ZoomableImageNaturalSize value={naturalSize}>{overlay}</ZoomableImageNaturalSize>
      ) : null}
    </div>
  );
  return renderLayout
    ? renderLayout(content, { width: naturalSize.width, height: naturalSize.height, zoom, fit })
    : content;
}
