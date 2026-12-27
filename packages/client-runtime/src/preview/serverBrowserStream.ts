// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- This browser and WebView transport runs without an Effect runtime.
import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";
import {
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  type PreviewStreamHostSetup,
  type PreviewViewportSetting,
} from "@t3tools/contracts/preview";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const PREVIEW_STREAM_BASE_PATH = "/api/preview-stream";

/** New hosts describe the engine. Older ones send a string or just engineLabel. */
export function previewEngineLabel(snapshot: {
  readonly engine?: unknown;
  readonly engineLabel?: string | undefined;
}): string | undefined {
  const { engine, engineLabel } = snapshot;
  const label =
    typeof engine === "object" && engine !== null && "label" in engine ? engine.label : engine;
  return (typeof label === "string" && label.trim()) || engineLabel?.trim() || undefined;
}

export interface PreviewStreamViewport {
  readonly viewportId?: number;
  readonly inputPending?: boolean;
  readonly width: number;
  readonly height: number;
}

export type PreviewStreamMouseButton = "none" | "left" | "middle" | "right";

export interface PreviewStreamControl {
  readonly canOperate: boolean;
  readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
  readonly generation: number;
  readonly phase?: "idle" | "releasing-input" | "releasing-navigation" | "disconnect-hold";
  readonly handoffOutcome?: "settled" | "still-loading" | "unknown";
  readonly lastInputSeq?: number;
  readonly droppedInputs?: number;
  readonly privateReleaseFailed?: boolean;
  readonly holdRemainingMs?: number;
  readonly dialog: null | {
    readonly dialogId?: string;
    readonly type: string;
    readonly message: string;
    readonly defaultValue: string;
    readonly authChallengeId?: string;
  };
}

export const previewStreamControlLabel = (
  control: PreviewStreamControl | null,
  resolve: M = mSource,
): string =>
  !control
    ? resolve(msg("Connecting..."))
    : !control.canOperate
      ? resolve(msg("Read-only"))
      : control.controller === "you"
        ? resolve(msg("You have control"))
        : control.controller === "agent"
          ? resolve(msg("Agent has control"))
          : control.controller === "another-viewer"
            ? resolve(msg("Another viewer has control"))
            : resolve(msg({ context: "preview stream status, viewing without control" })`Watching`);

const isPreviewStreamDialog = (value: unknown): value is PreviewStreamControl["dialog"] =>
  value === null ||
  (typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "defaultValue" in value &&
    typeof value.defaultValue === "string" &&
    (!("dialogId" in value) || typeof value.dialogId === "string") &&
    (!("authChallengeId" in value) || typeof value.authChallengeId === "string"));

const isCounter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Coordinates are page CSS px. */
export type PreviewStreamInput =
  | { readonly type: "takeControl" }
  | { readonly type: "cancelRelease" }
  | { readonly type: "endPrivateSignIn" }
  | { readonly seq?: number; readonly type: "releaseControl" }
  | {
      readonly type: "dialog";
      readonly accept: boolean;
      readonly promptText?: string;
      readonly authChallengeId?: string | undefined;
      readonly username?: string;
      readonly password?: string;
    }
  | { readonly type: "viewport"; readonly setting: PreviewViewportSetting }
  | {
      readonly seq?: number;
      readonly type: "mouse";
      readonly action: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button: PreviewStreamMouseButton;
      /** Pressed buttons: left 1, right 2, middle 4. */
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: number;
    }
  | {
      readonly seq?: number;
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    }
  | {
      readonly seq?: number;
      readonly type: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code: string;
      /** Windows virtual key code (DOM `keyCode`); Enter, Backspace, and arrows need it. */
      readonly keyCode?: number;
      /** Only for printable keys without Ctrl or Meta. */
      readonly text?: string;
      readonly modifiers: number;
    }
  | { readonly seq?: number; readonly type: "text"; readonly text: string }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly seq?: number; readonly type: "navigate"; readonly url: string }
  | { readonly seq?: number; readonly type: "history"; readonly delta: -1 | 1 }
  | { readonly seq?: number; readonly type: "reload"; readonly ignoreCache?: boolean }
  | { readonly type: "stopLoading" }
  | { readonly type: "probe"; readonly x: number; readonly y: number }
  | {
      readonly seq?: number;
      readonly type: "selectMenu";
      readonly id: string;
      readonly index: number;
    };

export interface PreviewStreamDownload {
  readonly fileName: string;
  readonly sizeBytes: number;
  /** Authenticated with the stream's own access; cookie sessions must send credentials. */
  readonly url: string;
}

export interface PreviewStreamFileChooser {
  readonly multiple: boolean;
  readonly accept: string;
  /** POST multipart `file` parts here; an empty form cancels the page's picker. */
  readonly uploadUrl: string;
  readonly credentials: boolean;
}

const previewStreamUploadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  chooser: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/upload?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      chooser,
    }).toString()}`,
    target.access,
  );

export async function uploadPreviewStreamFiles(
  chooser: PreviewStreamFileChooser,
  files: ReadonlyArray<Blob & { readonly name?: string }>,
): Promise<void> {
  const body = new FormData();
  for (const file of files) body.append("file", file, file.name ?? "file");
  const response = await fetch(chooser.uploadUrl, {
    method: "POST",
    body,
    credentials: chooser.credentials ? "include" : "omit",
  });
  if (!response.ok) throw new Error((await response.text()) || "The upload was refused.");
}

export const previewStreamDownloadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  id: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/download?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      id,
    }).toString()}`,
    target.access,
  );

/** A native select the controller pressed; answer with a `selectMenu` input. Box in page CSS px. */
export interface PreviewStreamSelectMenu {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
  readonly selectedIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const isSelectMenuOptions = (value: unknown): value is PreviewStreamSelectMenu["options"] =>
  Array.isArray(value) &&
  value.every(
    (option) =>
      typeof option === "object" &&
      option !== null &&
      typeof option.label === "string" &&
      typeof option.disabled === "boolean",
  );

export interface PreviewStreamProbe {
  readonly x: number;
  readonly y: number;
  readonly editable: boolean;
}

export interface PreviewStreamPointer {
  readonly phase: "move" | "click";
  readonly x: number;
  readonly y: number;
  readonly sequence: number;
}

export const previewStreamModifiers = (event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): number =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);

export interface PreviewStreamTarget {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  /** Viewer backing-store size in device px. The server never sends larger frames. */
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Passive viewers reduce their own access, including automatic control grants. */
  readonly interactive?: boolean;
  /** Starts with frame streaming paused while keeping viewer presence attached. */
  readonly paused?: boolean;
}

/** A decode can finish after a new viewport, pause or even another socket. */
export interface PreviewFrameTicket {
  readonly current: (bitmap: Pick<ImageBitmap, "width" | "height">) => boolean;
  readonly painted: () => void;
}

export function previewViewportChanged(
  previous: PreviewStreamViewport | null,
  next: PreviewStreamViewport,
) {
  return (
    !previous ||
    previous.viewportId !== next.viewportId ||
    previous.width !== next.width ||
    previous.height !== next.height
  );
}

/** Only old hosts need the proportional-size heuristic. */
export function previewFrameMapped(
  viewport: PreviewStreamViewport | null,
  canvas: HTMLCanvasElement,
  painted: boolean,
) {
  return (
    !!viewport &&
    painted &&
    !viewport.inputPending &&
    (viewport.viewportId !== undefined ||
      Math.abs(canvas.width * viewport.height - canvas.height * viewport.width) <=
        Math.max(viewport.width, viewport.height))
  );
}

export interface PreviewStreamEvents {
  readonly onFrame: (jpeg: ArrayBuffer, ticket?: PreviewFrameTicket) => void;
  readonly onViewport: (viewport: PreviewStreamViewport) => void;
  readonly onProbe?: (probe: PreviewStreamProbe) => void;
  readonly onPointer?: (pointer: PreviewStreamPointer) => void;
  readonly onControl?: (control: PreviewStreamControl) => void;
  readonly onClipboard?: (text: string) => void;
  readonly onDownload?: (download: PreviewStreamDownload) => void;
  readonly onPopup?: (tabId: string) => void;
  readonly onFileChooser?: (chooser: PreviewStreamFileChooser | null) => void;
  /** `null` when the page withdraws the menu or the connection that offered it ends. */
  readonly onSelectMenu?: (menu: PreviewStreamSelectMenu | null) => void;
  readonly onConnectedChange: (connected: boolean) => void;
  /** The upgrade was refused; refresh access and start a new client. */
  readonly onUnauthorized: () => void;
  readonly onGone?: () => void;
  readonly onHostSetup?: (setup: PreviewStreamHostSetup) => void;
  /** The server's browser cannot start; `reason` says why. */
  readonly onUnavailable?: (reason: string) => void;
}

export interface PreviewStreamClient {
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly setPaused: (paused: boolean) => void;
  /**
   * Changes the frame size cap on the open connection, since reconnecting drops control.
   * False when the server cannot (an older one, or not connected yet): reconnect instead.
   */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => boolean;
  readonly stop: () => void;
}

const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const PAUSE_MESSAGE = JSON.stringify({ type: "pause" });
const RESUME_MESSAGE = JSON.stringify({ type: "resume" });
export function createPreviewStreamClient(
  target: PreviewStreamTarget,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  let paused = target.paused === true;
  let maxWidth = Math.max(1, Math.round(target.maxWidth));
  let maxHeight = Math.max(1, Math.round(target.maxHeight));
  let frameCapSupported = false;
  const streamUrl = () => {
    const query = new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      maxWidth: String(maxWidth),
      maxHeight: String(maxHeight),
      viewportIds: "1",
    });
    if (target.interactive === false) query.set("interactive", "false");
    if (paused) query.set("paused", "true");
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };
  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let inputSeq = 0;
  let control: PreviewStreamControl | null = null;
  let fileChooser: string | null = null;
  let selectMenu: string | null = null;
  // Older servers ignore pause; their latest frame paints on resume so an idle page is not stale.
  let pausedFrame: ArrayBuffer | null = null;
  let viewport: PreviewStreamViewport | null = null;
  let paintedId: number | undefined;
  let retiredId = 0;

  // The server re-offers a picker still open, under a new id, when this viewer reattaches.
  const withdrawFileChooser = () => {
    if (fileChooser === null) return;
    fileChooser = null;
    events.onFileChooser?.(null);
  };
  // A menu's answer only reaches the server session that offered it.
  const withdrawSelectMenu = () => {
    if (selectMenu === null) return;
    selectMenu = null;
    events.onSelectMenu?.(null);
  };

  const connect = () => {
    if (stopped) return;
    // Input acknowledgements belong to a single viewer socket.
    inputSeq = 0;
    viewport = null;
    paintedId = undefined;
    retiredId = 0;
    let image: { viewportId: number; width: number; height: number } | null = null;
    const connectedPaused = paused;
    frameCapSupported = false;
    const ws = new WebSocket(streamUrl());
    ws.binaryType = "arraybuffer";
    socket = ws;
    let opened = false;
    let hostSetup: PreviewStreamHostSetup | null = null;
    let unavailable: string | null = null;
    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      opened = true;
      if (paused !== connectedPaused) ws.send(paused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      events.onConnectedChange(true);
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        failures = 0;
        ws.send(ACK_MESSAGE);
        // An empty message is the server timing the link by its ack.
        if (event.data.byteLength === 0) return;
        const frame = image;
        image = null;
        if (frame || viewport?.viewportId !== undefined) {
          if (!frame || paused || viewport?.viewportId !== frame.viewportId) return;
          const current = () =>
            socket === ws &&
            ws.readyState === WebSocket.OPEN &&
            !paused &&
            frame.viewportId > retiredId &&
            viewport?.viewportId === frame.viewportId;
          if (current())
            events.onFrame(event.data, {
              current: (bitmap) =>
                current() && bitmap.width === frame.width && bitmap.height === frame.height,
              painted: () => {
                // Recovery stills repeat until the server has seen a paint.
                if (!current() || (paintedId === frame.viewportId && !viewport?.inputPending))
                  return;
                paintedId = frame.viewportId;
                ws.send(JSON.stringify({ type: "painted", viewportId: paintedId }));
              },
            });
        } else if (paused) pausedFrame = event.data;
        else events.onFrame(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof message !== "object" || message === null) return;
      const {
        type,
        x,
        y,
        width,
        height,
        inputPending,
        viewportId,
        editable,
        canOperate,
        controller,
        generation,
        dialog,
        text,
        id,
        fileName,
        sizeBytes,
        multiple,
        accept,
        phase,
        handoffOutcome,
        lastInputSeq,
        droppedInputs,
        privateReleaseFailed,
        holdRemainingMs,
        sequence,
        tabId,
        options,
        selectedIndex,
        message: reason,
      } = message as Record<string, unknown>;
      if (type === "image" && isCounter(viewportId) && isCounter(width) && isCounter(height)) {
        image = { viewportId, width, height };
      } else if (type === "frameCapSupported") {
        frameCapSupported = true;
      } else if (type === "hostSetup") {
        hostSetup = decodeHostSetup(event.data);
      } else if (type === "unavailable" && typeof reason === "string") {
        unavailable = reason;
      } else if (
        type === "fileChooser" &&
        typeof id === "string" &&
        typeof multiple === "boolean" &&
        typeof accept === "string"
      ) {
        fileChooser = id;
        events.onFileChooser?.({
          multiple,
          accept,
          uploadUrl: previewStreamUploadUrl(target, id),
          credentials: target.access.credentials,
        });
      } else if (
        type === "selectMenu" &&
        typeof id === "string" &&
        isSelectMenuOptions(options) &&
        typeof selectedIndex === "number" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number"
      ) {
        selectMenu = id;
        events.onSelectMenu?.({ id, options, selectedIndex, x, y, width, height });
      } else if (type === "selectMenuClosed" && typeof id === "string") {
        if (selectMenu === id) withdrawSelectMenu();
      } else if (type === "fileChooserClosed" && typeof id === "string") {
        if (fileChooser !== id) return;
        fileChooser = null;
        events.onFileChooser?.(null);
      } else if (
        type === "pointer" &&
        (phase === "move" || phase === "click") &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof sequence === "number"
      ) {
        events.onPointer?.({ phase, x, y, sequence });
      } else if (type === "popup" && typeof tabId === "string") {
        events.onPopup?.(tabId);
      } else if (type === "clipboard" && typeof text === "string") {
        events.onClipboard?.(text);
      } else if (
        type === "download" &&
        typeof id === "string" &&
        typeof fileName === "string" &&
        typeof sizeBytes === "number"
      ) {
        events.onDownload?.({
          fileName,
          sizeBytes,
          url: previewStreamDownloadUrl(target, id),
        });
      } else if (type === "viewport" && typeof width === "number" && typeof height === "number") {
        failures = 0;
        if (isCounter(viewportId)) {
          if (viewportId <= retiredId || viewportId < (viewport?.viewportId ?? 0)) return;
          if (viewportId === viewport?.viewportId) {
            // A generation has exactly one layout and its release is final.
            if (width !== viewport.width || height !== viewport.height) return;
            if (viewport.inputPending === false || typeof inputPending !== "boolean") return;
          }
          if (paused) retiredId = viewportId;
          // A late transport acknowledgement cannot make an unpainted picture usable.
          if (inputPending === false && paintedId !== viewportId) return;
        } else if (viewport?.viewportId !== undefined) return;
        const next = {
          width,
          height,
          ...(isCounter(viewportId) ? { viewportId } : {}),
          ...(typeof inputPending === "boolean" ? { inputPending } : {}),
        };
        if (previewViewportChanged(viewport, next)) {
          pausedFrame = null;
          paintedId = undefined;
        }
        viewport = next;
        events.onViewport(next);
      } else if (
        type === "probe" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof editable === "boolean"
      ) {
        events.onProbe?.({ x, y, editable });
      } else if (
        type === "control" &&
        typeof canOperate === "boolean" &&
        (controller === "agent" ||
          controller === "you" ||
          controller === "another-viewer" ||
          controller === "unclaimed") &&
        typeof generation === "number" &&
        isPreviewStreamDialog(dialog)
      ) {
        const nextControl: PreviewStreamControl = {
          canOperate,
          controller,
          generation,
          dialog,
          ...(phase === "idle" ||
          phase === "releasing-input" ||
          phase === "releasing-navigation" ||
          phase === "disconnect-hold"
            ? { phase }
            : {}),
          ...(handoffOutcome === "settled" ||
          handoffOutcome === "still-loading" ||
          handoffOutcome === "unknown"
            ? { handoffOutcome }
            : {}),
          ...(isCounter(lastInputSeq) ? { lastInputSeq } : {}),
          ...(privateReleaseFailed === true ? { privateReleaseFailed } : {}),
          ...(isCounter(droppedInputs) ? { droppedInputs } : {}),
          ...(isCounter(holdRemainingMs) ? { holdRemainingMs } : {}),
        };
        inputSeq = Math.max(inputSeq, nextControl.lastInputSeq ?? 0);
        control = nextControl;
        events.onControl?.(nextControl);
      }
    });
    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      if (opened) events.onConnectedChange(false);
      if (stopped) return;
      if (event.code === 4404) {
        stopped = true;
        events.onGone?.();
        return;
      }
      if (event.code === PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE) {
        stopped = true;
        events.onHostSetup?.(hostSetup ?? decodeHostSetup(event.reason));
        return;
      }
      if (event.code === PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE) {
        stopped = true;
        events.onUnavailable?.(unavailable ?? event.reason);
        return;
      }
      // Rejected upgrades surface as 1006 before open for both cookies and tickets.
      if (event.code === 1008 || event.code === 4401 || (!opened && event.code === 1006)) {
        stopped = true;
        events.onUnauthorized();
        return;
      }
      retryTimer = setTimeout(connect, Math.min(500 * 2 ** failures++, 10_000));
    });
    ws.addEventListener("error", () => ws.close());
  };

  connect();

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (!control?.canOperate) return false;
      if (input.type !== "takeControl" && control.controller !== "you") return false;
      const mapped = ["mouse", "key", "wheel", "text", "probe", "selectMenu"].includes(input.type);
      const id = viewport?.viewportId;
      // Old hosts rely on the viewer to release buttons and keys across a resize.
      const legacyRelease =
        id === undefined &&
        (input.type === "mouse" || input.type === "key") &&
        input.action === "up";
      if (
        mapped &&
        (paused ||
          (viewport?.inputPending && !legacyRelease) ||
          (id !== undefined && (id <= retiredId || paintedId !== id)))
      )
        return false;
      const message = mapped && id !== undefined ? { ...input, viewportId: id } : input;
      switch (input.type) {
        case "mouse":
        case "key":
        case "text":
        case "wheel":
        case "navigate":
        case "reload":
        case "history":
        case "selectMenu":
        case "releaseControl":
          // Web and the mobile WebView share this gate, including queued pointer events.
          if (control.phase && control.phase !== "idle") return false;
          inputSeq = Math.max(inputSeq + 1, isCounter(input.seq) ? input.seq : 0);
          socket.send(JSON.stringify({ ...message, seq: inputSeq }));
          break;
        default:
          socket.send(JSON.stringify(message));
      }
      return true;
    },
    setPaused: (nextPaused) => {
      if (stopped || paused === nextPaused) return;
      if (nextPaused && viewport?.viewportId !== undefined) {
        retiredId = viewport.viewportId;
        paintedId = undefined;
      }
      paused = nextPaused;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(nextPaused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      }
      const frame = pausedFrame;
      pausedFrame = null;
      if (!nextPaused && frame) events.onFrame(frame);
    },
    setFrameCap: (nextWidth, nextHeight) => {
      nextWidth = Math.max(1, Math.round(nextWidth));
      nextHeight = Math.max(1, Math.round(nextHeight));
      if (stopped || (nextWidth === maxWidth && nextHeight === maxHeight)) return true;
      maxWidth = nextWidth;
      maxHeight = nextHeight;
      if (socket?.readyState !== WebSocket.OPEN || !frameCapSupported) return false;
      socket.send(JSON.stringify({ type: "frameCap", maxWidth, maxHeight }));
      return true;
    },
    stop: () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      const ws = socket;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      ws?.close();
    },
  };
}

export interface PreviewFramePainter {
  readonly paint: (jpeg: ArrayBuffer, ticket?: PreviewFrameTicket) => void;
  readonly stop: () => void;
}

/** One decode at a time, keeping only the latest waiting frame for slow viewers. */
export function createPreviewFramePainter(
  canvas: HTMLCanvasElement,
  onPainted?: () => void,
): PreviewFramePainter {
  const context = canvas.getContext("2d");
  let stopped = false;
  let decoding = false;
  let waiting: [ArrayBuffer, PreviewFrameTicket | undefined] | null = null;
  const draw = (jpeg: ArrayBuffer, ticket?: PreviewFrameTicket) => {
    decoding = true;
    void createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
      .then((bitmap) => {
        if (stopped || !context || (ticket && !ticket.current(bitmap))) {
          bitmap.close();
          return;
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        ticket?.painted();
        onPainted?.();
      })
      .catch(() => undefined)
      .finally(() => {
        decoding = false;
        const next = waiting;
        waiting = null;
        if (next && !stopped) draw(...next);
      });
  };
  return {
    paint: (jpeg, ticket) => {
      if (stopped) return;
      if (decoding) waiting = [jpeg, ticket];
      else draw(jpeg, ticket);
    },
    stop: () => {
      stopped = true;
      waiting = null;
    },
  };
}

const decodeHostSetup = (reason: string): PreviewStreamHostSetup => {
  try {
    const value = JSON.parse(reason) as Partial<PreviewStreamHostSetup>;
    if (
      (value.need === "sandbox" || value.need === "libraries") &&
      typeof value.command === "string"
    ) {
      return { need: value.need, command: value.command };
    }
  } catch {}
  return { need: "sandbox", command: "sudo npx t3 browser setup" };
};

export const previewStreamHostSetupMessage = (
  setup: PreviewStreamHostSetup,
  resolve: M = mSource,
) =>
  setup.need === "sandbox"
    ? resolve(
        msg(
          "This server's host blocks the sandbox its browser runs in. Run this once on the host, then try again:",
        ),
      )
    : resolve(
        msg(
          "This server's host is missing libraries its browser needs. Run this once on the host, then try again:",
        ),
      );
