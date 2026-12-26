// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date -- This browser and WebView transport runs without an Effect runtime.

import {
  createDuoControl,
  type DuoCommand,
  type DuoControlState,
  type DuoPose,
} from "./duoControl.ts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { createCanvasFrameSink, type DeviceFrameSink } from "./frame.ts";
import { type DeviceHubAccess, withDeviceHubQuery } from "./hubAccess.ts";
import type { DevicePlatform } from "@t3tools/contracts/device";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  createDecoderRecovery,
  DECODER_OVERLOAD,
  DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS,
} from "../jones/device/decodeOverload.ts";
import {
  duoPhysicalRotation,
  observedDuoHingeState,
  type DuoPhysicalOrientation,
} from "../jones/device/duoHingeState.ts";
import { createSimulatorPaste, type DevicePasteFailure } from "../jones/device/simulatorPaste.ts";
import type {
  StreamDiagnostics,
  StreamReconnectReason,
} from "../jones/device/streamDiagnostics.ts";
import { createTouchMoves } from "../jones/device/touchMoves.ts";

export type DeviceStreamStatus = "connecting" | "streaming" | "error";

export interface DeviceScreenSize {
  readonly width: number;
  readonly height: number;
  readonly orientation: "portrait" | "portrait_upside_down" | "landscape_left" | "landscape_right";
  readonly screenId?: number;
  readonly supportsHingeAngle?: boolean;
  readonly supportsPhysicalOrientation?: boolean;
  readonly hingeAngle?: number;
  readonly hingePose?: DuoPose | null;
  readonly physicalOrientation?: DuoPhysicalOrientation;
  readonly tableMode?: boolean;
  readonly tableModeAvailable?: boolean;
}

const screenOrientationSchema = Schema.Literals([
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
]);
const isScreenOrientation = Schema.is(screenOrientationSchema);
const screenConfigSchema = Schema.Struct({
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
  orientation: screenOrientationSchema,
  screenOrientation: Schema.optionalKey(Schema.Unknown),
  observedDeviceState: Schema.optionalKey(Schema.Unknown),
  inputUnavailable: Schema.optionalKey(Schema.Boolean),
  screenId: Schema.optionalKey(Schema.Number),
  supportsHingeAngle: Schema.optionalKey(Schema.Boolean),
  supportsPhysicalOrientation: Schema.optionalKey(Schema.Boolean),
  hingeAngle: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 180 })),
  ),
  hingePose: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["closed", "book", "open", "laptop", "tent"])),
  ),
  tableMode: Schema.optionalKey(Schema.Boolean),
  tableModeAvailable: Schema.optionalKey(Schema.Boolean),
});
const controlReplySchema = Schema.Struct({
  requestId: Schema.Int,
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});
const decodeScreenConfig = Schema.decodeUnknownOption(screenConfigSchema);
const decodeControlReply = Schema.decodeUnknownOption(controlReplySchema);
const iceServerSchema = Schema.Struct({
  urls: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  username: Schema.optionalKey(Schema.String),
  credential: Schema.optionalKey(Schema.String),
});
const webRtcSettingsSchema = Schema.Struct({
  transport: Schema.optionalKey(Schema.Unknown),
  iceServers: Schema.optionalKey(Schema.Array(iceServerSchema)),
  iceTransportPolicy: Schema.optionalKey(Schema.Literals(["all", "relay"])),
});
// serve-sim reports its stream settings as `streamSettings` (Expo) or `stream`.
const serveSimApiSchema = Schema.Struct({
  streamSettings: Schema.optionalKey(Schema.Unknown),
  stream: Schema.optionalKey(Schema.Unknown),
});
const decodeServeSimApi = Schema.decodeUnknownOption(serveSimApiSchema);
const decodeWebRtcSettings = Schema.decodeUnknownOption(webRtcSettingsSchema);
type WebRtcSettings = typeof webRtcSettingsSchema.Type;

function readScreenConfig(config: typeof screenConfigSchema.Type): DeviceScreenSize {
  const {
    inputUnavailable: _inputUnavailable,
    screenOrientation,
    observedDeviceState,
    ...legacy
  } = config;
  if (!legacy.supportsHingeAngle) return legacy;
  const native = observedDuoHingeState(observedDeviceState);
  if (!native) return legacy;
  const {
    hingeAngle: _hingeAngle,
    hingePose: _hingePose,
    tableMode: _tableMode,
    tableModeAvailable: _tableModeAvailable,
    ...screen
  } = legacy;
  return {
    ...screen,
    ...native,
    orientation: isScreenOrientation(screenOrientation) ? screenOrientation : screen.orientation,
  };
}
const decodeLeaseEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
const leaseEnded = (reason: string, resolve: M) => resolve(msg`Device lease ended: ${{ reason }}`);
const decodeTransportLocked = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.Literal("stream_transport_locked"),
    transport: Schema.Literal("webrtc"),
  }),
);
const decodeWebRtcAnswer = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("answer"), sdp: Schema.String }),
);

export interface DuoPanelSinks {
  readonly cover: DeviceFrameSink;
  readonly inner: DeviceFrameSink;
  /** Invalidate captured input synchronously, before React can commit the new layout. */
  readonly onScreen?: (screen: DeviceScreenSize) => void;
}

export interface DeviceStreamEvents {
  readonly onDuoControl?: (state: DuoControlState) => void;
  readonly onDuoUnavailable?: (detail?: string) => void;
  /** A bounded negotiation retry or transport switch can keep using the current route. */
  readonly onStatus: (status: DeviceStreamStatus, detail?: string, reason?: "recovering") => void;
  /** The decoder is restarting on the existing route, possibly before its first frame. */
  readonly onVideoRecovering?: () => void;
  readonly onScreen: (screen: DeviceScreenSize) => void;
  readonly onUnauthorized: () => void;
  /**
   * H.264 cannot be decoded here (no WebCodecs, or the simulator's profile is
   * unsupported); the owner should show an `<img>` instead of the canvas
   * and attach it with `setMjpegImage` so the client can observe real frames.
   */
  readonly onMjpegFallback: (url: string) => void;
  /**
   * The stream moved from MJPEG back to painting the canvas, because the
   * device serves WebRTC only; the owner should show the canvas again.
   */
  readonly onCanvasVideo?: () => void;
  readonly onInputConnected: (connected: boolean, detail?: string) => void;
}

export interface DeviceStreamTarget {
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly access: DeviceHubAccess;
  /** Native iOS WebViews can use MJPEG without cross-origin fetch or secure-context support. */
  readonly preferMjpeg?: boolean;
  readonly panelId?: 1 | 3;
  readonly videoOnly?: boolean;
  /** The host speaks only serve-sim's AVCC stream and input socket, on both platforms (Simlock). */
  readonly serveSimOnly?: boolean;
  /** A standby must paint live video and confirm usable input before replacing the selected stream. */
  readonly requireLiveReadiness?: boolean;
}

export type DeviceHardwareButton = "home" | "back" | "recents" | "power" | "appSwitcher";

const RETRY_DELAY_MS = 1_000;
const INPUT_ADMISSION_TIMEOUT_MS = 8_000;
// A WebRTC feed that shows no frame for this long is reconnected; checked
// every WEBRTC_STALL_CHECK_MS, so a transient `disconnected` peer that
// recovers is left alone.
const WEBRTC_STALL_TIMEOUT_MS = DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS;
const WEBRTC_STALL_CHECK_MS = 5_000;
const TRANSPORT_PROBE_TIMEOUT_MS = 5_000;
// Offers carry every candidate: serve-sim does not accept trickled ICE.
const ICE_GATHERING_TIMEOUT_MS = 2_000;
// A gathering cut short without a reflexive or relay candidate is retried
// with twice the deadline, up to this; then the offer goes as gathered. The
// whole sequence stays inside the first-frame deadline, which retries do
// not extend.
const ICE_GATHERING_MAX_TIMEOUT_MS = 4_000;
const MJPEG_FRAME_CHECK_MS = 250;
const FRAME_DURATION_US = 16_667;
const SEMU_MAGIC = 0x53454d55;
const SEMU_HEADER_BYTES = 16;
const SEMU_FLAG_KEY = 1;
const SOFT_DECODE_QUEUE = 8;
// expo-device-hub 0.15.3 serve-emu input.js MAX_TEXT_BYTES limits packets to 300 UTF-8 bytes.
const ANDROID_MAX_TEXT_BYTES = 300;
// The pinned hub queue depth is 128; the client does not read queue rejections.
const ANDROID_MAX_TEXT_CHUNKS = 64;
const HOME_DOUBLE_TAP_MS = 400;

const IOS_MSG_TOUCH = 0x03;
const IOS_MSG_BUTTON = 0x04;
const IOS_MSG_KEY = 0x06;
const IOS_MSG_ORIENTATION = 0x07;
const IOS_MSG_PASTE = 0x12;
const IOS_TAG_SCREEN_CONFIG = 0x82;
const IOS_TAG_INPUT_ADMITTED = 0x83;
const IOS_TAG_PASTE_DONE = 0x92;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** serve-sim requires a v4 UUID; `crypto.randomUUID` is missing over plain-HTTP LAN origins. */
function webRtcSessionId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const isWebCodecsSupported = (): boolean =>
  typeof globalThis !== "undefined" &&
  "VideoDecoder" in globalThis &&
  "EncodedVideoChunk" in globalThis;

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function taggedJson(tag: number, payload: unknown): Uint8Array<ArrayBuffer> {
  const json = encoder.encode(JSON.stringify(payload));
  const out = new Uint8Array(1 + json.length);
  out[0] = tag;
  out.set(json, 1);
  return out;
}

export function avcCodecString(bytes: Uint8Array): string {
  if (bytes.length < 4) return "avc1.42E01E";
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  return `avc1.${hex(bytes[1]!)}${hex(bytes[2]!)}${hex(bytes[3]!)}`;
}

export function parseSemuPacket(raw: ArrayBuffer): {
  readonly data: Uint8Array;
  readonly isKey: boolean | null;
  readonly timestamp: number | null;
} {
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength > SEMU_HEADER_BYTES) {
    const view = new DataView(raw, 0, SEMU_HEADER_BYTES);
    if (view.getUint32(0, false) === SEMU_MAGIC && view.getUint8(4) === 1) {
      const pts = view.getBigUint64(8, false);
      return {
        data: bytes.subarray(SEMU_HEADER_BYTES),
        isKey: (view.getUint8(5) & SEMU_FLAG_KEY) !== 0,
        timestamp: pts <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pts) : null,
      };
    }
  }
  return { data: bytes, isKey: null, timestamp: null };
}

const isVideoSessionMessage = (text: string) => {
  try {
    const message = JSON.parse(text) as { type?: unknown };
    return message.type === "video-session";
  } catch {
    return false;
  }
};

export function scanAccessUnit(buf: Uint8Array): { isKey: boolean; sps: Uint8Array | null } {
  let isKey = false;
  let sps: Uint8Array | null = null;
  const len = buf.length;
  let i = 0;
  while (i + 2 < len) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let codeLen = 0;
      if (buf[i + 2] === 1) codeLen = 3;
      else if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) codeLen = 4;
      if (codeLen) {
        const nalType = buf[i + codeLen]! & 0x1f;
        if (nalType === 7 && !sps) sps = buf.subarray(i + codeLen);
        if (nalType === 5) isKey = true;
        i += codeLen + 1;
        continue;
      }
    }
    i++;
  }
  return { isKey, sps };
}

export type AvccChunk = {
  readonly type: "description" | "keyframe" | "delta" | "seed" | "end";
  readonly payload: Uint8Array;
};

const AVCC_TAGS: Record<number, AvccChunk["type"] | undefined> = {
  1: "description",
  2: "keyframe",
  3: "delta",
  4: "seed",
  // Simlock's final frame on a lease that ended, carrying `{ reason }`.
  7: "end",
};

export class AvccDemuxer {
  private buffer = new Uint8Array(64 * 1024);
  private length = 0;

  push(bytes: Uint8Array): AvccChunk[] {
    if (this.length + bytes.length > this.buffer.length) {
      let capacity = this.buffer.length;
      while (capacity < this.length + bytes.length) capacity *= 2;
      const grown = new Uint8Array(capacity);
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;

    const chunks: AvccChunk[] = [];
    let offset = 0;
    while (this.length - offset >= 4) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4);
      const frameLength = view.getUint32(0, false);
      if (this.length - offset - 4 < frameLength) break;
      if (frameLength >= 1) {
        const type = AVCC_TAGS[this.buffer[offset + 4]!];
        if (type) {
          chunks.push({ type, payload: this.buffer.slice(offset + 5, offset + 4 + frameLength) });
        }
      }
      offset += 4 + frameLength;
    }
    if (offset > 0) {
      this.buffer.copyWithin(0, offset, this.length);
      this.length -= offset;
    }
    return chunks;
  }

  reset(): void {
    this.length = 0;
  }
}

export interface DeviceStreamClient {
  readonly start: () => void;
  readonly stop: () => void;
  readonly isVideoReady: () => boolean;
  readonly isInputReady: () => boolean;
  /**
   * `stop()` detaches it; attach a fresh image for each restart.
   */
  readonly setMjpegImage: (image: HTMLImageElement | null) => void;
  /** Normalized 0..1 coordinates in the displayed frame. */
  readonly sendTouch: (phase: "begin" | "move" | "end", x: number, y: number) => void;
  readonly sendKey: (event: KeyboardEvent, phase: "down" | "up") => void;
  /** Enters text into the focused field: typed on Android, pasted on iOS. Resolves null when done. */
  readonly sendText: (text: string) => Promise<DevicePasteFailure | null>;
  readonly pressButton: (button: DeviceHardwareButton) => void;
  readonly rotate: () => void;
  readonly setOrientation: (orientation: DeviceScreenSize["orientation"]) => void;
  readonly controlDuo: (command: DuoCommand) => void;
  readonly setDuoPanels: (panels: DuoPanelSinks | null) => void;
  readonly sendRawTouch: (phase: "begin" | "move" | "end", x: number, y: number) => void;
  /** Starts recording into `diagnostics`, or stops with null. Off unless set. */
  readonly setDiagnostics: (diagnostics: StreamDiagnostics | null) => void;
}

const HID_USAGE_BY_CODE: Readonly<Record<string, number>> = {
  Enter: 0x28,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  Delete: 0x4c,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,
  NumpadDivide: 0x54,
  NumpadMultiply: 0x55,
  NumpadSubtract: 0x56,
  NumpadAdd: 0x57,
  NumpadEnter: 0x58,
  Numpad1: 0x59,
  Numpad2: 0x5a,
  Numpad3: 0x5b,
  Numpad4: 0x5c,
  Numpad5: 0x5d,
  Numpad6: 0x5e,
  Numpad7: 0x5f,
  Numpad8: 0x60,
  Numpad9: 0x61,
  Numpad0: 0x62,
  NumpadDecimal: 0x63,
  NumpadEqual: 0x67,
  ControlLeft: 0xe0,
  ShiftLeft: 0xe1,
  AltLeft: 0xe2,
  MetaLeft: 0xe3,
  ControlRight: 0xe4,
  ShiftRight: 0xe5,
  AltRight: 0xe6,
  MetaRight: 0xe7,
};

function hidUsageForCode(code: string): number | null {
  if (/^Key[A-Z]$/.test(code)) return 0x04 + (code.charCodeAt(3) - 65);
  if (/^Digit[1-9]$/.test(code)) return 0x1e + (code.charCodeAt(5) - 49);
  if (code === "Digit0") return 0x27;
  return HID_USAGE_BY_CODE[code] ?? null;
}

const ANDROID_KEYCODE_BY_KEY: Readonly<Record<string, number>> = {
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Tab: 61,
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
};

const IOS_ORIENTATIONS: ReadonlyArray<DeviceScreenSize["orientation"]> = [
  "portrait",
  "landscape_left",
  "portrait_upside_down",
  "landscape_right",
];

export function createDeviceStreamClient(
  target: DeviceStreamTarget,
  output: HTMLCanvasElement | DeviceFrameSink,
  events: DeviceStreamEvents,
  resolve: M = mSource,
): DeviceStreamClient {
  const { access, platform, deviceId } = target;
  const sink = "present" in output ? output : createCanvasFrameSink(output);
  // Android normally streams over serve-emu's socket; a serve-sim-only host serves it like iOS.
  const serveSimOnly = target.serveSimOnly === true;
  const avcc = platform === "ios" || serveSimOnly;
  const vendor = avcc ? "/vendor/serve-sim" : "/vendor/serve-emu";
  const device = encodeURIComponent(deviceId);
  const httpUrl = (path: string) =>
    withDeviceHubQuery(`${access.httpBase}${vendor}${path}`, access);
  const wsUrl = (path: string) => withDeviceHubQuery(`${access.wsBase}${vendor}${path}`, access);
  const useWebCodecs =
    isWebCodecsSupported() && !(platform === "ios" && target.preferMjpeg && !serveSimOnly);

  let stopped = true;
  let lastHomePress = -Infinity;
  let socket: WebSocket | null = null;
  let controller: AbortController | null = null;
  const retryTimers = new Map<"video" | "input", ReturnType<typeof setTimeout>>();
  let admissionTimer: ReturnType<typeof setTimeout> | undefined;
  const clearAdmissionTimer = () => {
    clearTimeout(admissionTimer);
    admissionTimer = undefined;
  };
  let primeController: AbortController | null = null;
  let videoDecoder: VideoDecoder | null = null;
  let decodedVideoGeneration: number | null = null;
  let iosInputAdmitted = false;
  let iosInputUnavailable: boolean | undefined;
  let timestamp = 0;
  let awaitingKeyframe = true;
  let screen: DeviceScreenSize | null = null;
  let firstFrame = false;
  let configuring = false;
  let rebuildingAndroidDecoder = false;
  let mjpeg = false;
  // Without WebCodecs an iOS feed tries WebRTC before MJPEG and drops to MJPEG once if a
  // first-frame window passes without video. Cleared then, so MJPEG errors cannot bounce it.
  let mjpegIfWebRtcStalls = false;
  let generation = 0;
  let decoderEpoch = 0;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let videoReadTimer: ReturnType<typeof setTimeout> | null = null;
  let mjpegImage: HTMLImageElement | null = null;
  let releaseImage: (() => void) | null = null;
  let videoGeneration = 0;
  let panelClients: DeviceStreamClient[] = [];
  let panelSinks: DuoPanelSinks | null = null;
  let rotationCursor: DeviceScreenSize["orientation"] | null = null;
  let pendingOrientation: { requestId: number } | null = null;
  let iceGatheringDeadlineMs = ICE_GATHERING_TIMEOUT_MS;
  const decoderRecovery = createDecoderRecovery();
  let diagnostics: StreamDiagnostics | null = null;
  let peer: {
    connection: RTCPeerConnection;
    sessionId: string;
    video: HTMLVideoElement;
    offer: AbortController;
  } | null = null;
  const touchMoves = createTouchMoves<Uint8Array<ArrayBuffer> | string>({
    send: (payload) => write(payload),
    backlogged: () => (socket?.bufferedAmount ?? 0) > 0,
  });
  const simulatorPaste = createSimulatorPaste({
    encode: (body) => taggedJson(IOS_MSG_PASTE, body),
    send: (message) => send(message),
  });
  const iosInputReady = () =>
    iosInputAdmitted && !(iosInputUnavailable ?? target.requireLiveReadiness);
  const duoControl = createDuoControl({
    send(request) {
      if (!iosInputReady() || socket?.readyState !== WebSocket.OPEN || !screen?.supportsHingeAngle)
        return false;
      if (request.command.control === "physical" && !screen.supportsPhysicalOrientation)
        return false;
      try {
        pendingOrientation = null;
        if (request.command.control === "orientation") {
          const value = request.command.value;
          pendingOrientation = { requestId: request.requestId };
          rotationCursor = value;
          // Upstream serializes orientation with hinge commands, then broadcasts config.
          // An orientation-locked app can keep its framebuffer orientation after the sensor rotates.
          socket.send(taggedJson(IOS_MSG_ORIENTATION, { orientation: value }));
        } else socket.send(taggedJson(0x10, request));
        return true;
      } catch {
        return false;
      }
    },
    onChange(state) {
      if (!state.pending) pendingOrientation = null;
      events.onDuoControl?.(state);
    },
  });
  const videoPath = `/helper/${device}${target.panelId ? `/panel/${target.panelId}` : ""}/stream.avcc`;

  const mjpegUrl = () => httpUrl(`/helper/${device}/stream.mjpeg`);
  const hasMjpegFrame = (image: HTMLImageElement | null) =>
    image !== null && image.naturalWidth > 0 && image.naturalHeight > 0;
  const isVideoCurrent = (feed: number) => !stopped && videoGeneration === feed;

  const setStatus = (status: DeviceStreamStatus, detail?: string, reason?: "recovering") => {
    if (stopped) return;
    if (reason) events.onStatus(status, detail, reason);
    else events.onStatus(status, detail);
  };

  const clearFrameTimer = () => {
    if (frameTimer !== null) clearTimeout(frameTimer);
    frameTimer = null;
  };

  const fail = (detail: string) => {
    if (stopped) return;
    stop();
    events.onInputConnected(false, detail);
    events.onStatus("error", detail);
  };

  /** Bounds the wait for the next painted frame. */
  const awaitFrame = () => {
    if (stopped) return;
    firstFrame = false;
    if (frameTimer === null) {
      frameTimer = setTimeout(
        () =>
          mjpegIfWebRtcStalls
            ? webRtcToMjpeg()
            : fail(resolve(msg("No video received from the device. Reconnect to try again."))),
        DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS,
      );
    }
  };

  const connecting = (detail?: string, reason?: "recovering") => {
    awaitFrame();
    setStatus("connecting", detail, reason);
  };

  const frameReceived = () => {
    if (firstFrame) return;
    firstFrame = true;
    rebuildingAndroidDecoder = false;
    clearFrameTimer();
    setStatus("streaming");
  };

  const observeMjpegImage = () => {
    releaseImage?.();
    releaseImage = null;
    const image = mjpegImage;
    if (!image || stopped || !mjpeg) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let released = false;
    const check = () => {
      if (released || stopped) return;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (hasMjpegFrame(image)) frameReceived();
      else {
        // Multipart images may not emit load until the response ends.
        timer = setTimeout(check, MJPEG_FRAME_CHECK_MS);
      }
    };
    const error = () => {
      if (released) return;
      const failure = resolve(msg("Could not receive the device stream. Reconnect to try again."));
      // An <img> cannot read the 409 that a WebRTC-only serve-sim answers with.
      if (typeof RTCPeerConnection === "undefined") fail(failure);
      else void switchToWebRtc(failure, false);
    };
    image.addEventListener("load", check);
    image.addEventListener("error", error);
    releaseImage = () => {
      released = true;
      if (timer !== null) clearTimeout(timer);
      image.removeEventListener("load", check);
      image.removeEventListener("error", error);
      image.removeAttribute("src");
    };
    image.src = mjpegUrl();
    check();
  };

  const setMjpegImage = (image: HTMLImageElement | null) => {
    if (mjpegImage === image) return;
    releaseImage?.();
    releaseImage = null;
    mjpegImage = image;
    observeMjpegImage();
  };

  const fallBackToMjpeg = () => {
    if (stopped || mjpeg) return;
    const feed = videoGeneration;
    diagnostics?.fellBack("to-mjpeg");
    mjpeg = true;
    controller?.abort();
    controller = null;
    closeDecoder();
    connecting(undefined, "recovering");
    if (!isVideoCurrent(feed)) return;
    events.onMjpegFallback(mjpegUrl());
    if (!releaseImage) observeMjpegImage();
  };

  const paint = (source: CanvasImageSource, width: number, height: number, seed = false) => {
    if (stopped) return;
    if (!avcc && (screen?.width !== width || screen.height !== height)) {
      screen = { width, height, orientation: width > height ? "landscape_left" : "portrait" };
      events.onScreen(screen);
    }
    if (!sink.present(source, width, height)) {
      fail(resolve(msg("Could not display the device stream. Reconnect to try again.")));
      return;
    }
    diagnostics?.painted(width, height);
    if (!seed || !target.requireLiveReadiness) frameReceived();
  };

  const closeDecoder = (rebuildingAndroid = false) => {
    const recovering = rebuildingAndroid || (videoDecoder !== null && firstFrame);
    decoderEpoch++;
    // Closing a decoder discards the frames it had not decoded yet.
    diagnostics?.dropped(videoDecoder?.decodeQueueSize ?? 0);
    try {
      videoDecoder?.close();
    } catch {}
    videoDecoder = null;
    awaitingKeyframe = true;
    if (recovering && !stopped) events.onVideoRecovering?.();
  };

  const rebuildAndroidVideo = (reason?: "decoder-error" | "decoder-overload") => {
    closeDecoder(true);
    configuring = false;
    rebuildingAndroidDecoder = true;
    // Keep the painted frame and the existing deadline while the next decoder starts.
    awaitFrame();
    if (reason === "decoder-overload") {
      scheduleRetry("video", requestKeyframe, decoderRecovery.nextDelayMs());
    } else {
      requestKeyframe();
    }
  };

  const recoverDecoder = (reason: "decoder-error" | "decoder-overload" = "decoder-error") => {
    if (serveSimOnly) {
      // A new AVCC request starts a fresh capture with a keyframe; there is no MJPEG.
      closeDecoder();
      controller?.abort();
    } else if (platform === "ios") fallBackToMjpeg();
    else {
      diagnostics?.reconnected(reason);
      rebuildAndroidVideo(reason);
    }
  };

  const makeDecoder = () => {
    const feedGeneration = videoGeneration;
    const decoder = new VideoDecoder({
      output: (frame) => {
        try {
          if (videoDecoder === decoder && (!avcc || feedGeneration === videoGeneration)) {
            decodedVideoGeneration = feedGeneration;
            paint(frame, frame.displayWidth, frame.displayHeight);
          }
        } finally {
          frame.close();
        }
      },
      error: () => {
        if (stopped || videoDecoder !== decoder || (avcc && feedGeneration !== videoGeneration))
          return;
        recoverDecoder();
      },
    });
    return decoder;
  };

  const configureDecoder = async (
    config: VideoDecoderConfig,
    isCurrent = () => !stopped,
  ): Promise<boolean> => {
    const epoch = decoderEpoch;
    const full: VideoDecoderConfig = { ...config, optimizeForLatency: true };
    const support = await VideoDecoder.isConfigSupported(full).catch(() => ({ supported: false }));
    if (!isCurrent() || epoch !== decoderEpoch) return false;
    if (!support.supported) {
      if (rebuildingAndroidDecoder) recoverDecoder();
      else if (platform === "android")
        fail(resolve(msg`This browser cannot decode ${{ codec: config.codec }}.`));
      return false;
    }
    try {
      if (!videoDecoder || videoDecoder.state === "closed") videoDecoder = makeDecoder();
      videoDecoder.configure(full);
      return true;
    } catch (cause) {
      if (rebuildingAndroidDecoder) recoverDecoder();
      else if (platform === "android")
        fail(resolve(msg`Video decoder: ${{ message: (cause as Error).message }}`));
      return false;
    }
  };

  const decode = (isKey: boolean, data: Uint8Array, pts?: number | null) => {
    diagnostics?.received(data.byteLength, videoDecoder?.decodeQueueSize ?? 0);
    if (!videoDecoder || videoDecoder.state !== "configured") return;
    if (awaitingKeyframe) {
      if (!isKey) {
        diagnostics?.dropped(1);
        return;
      }
      awaitingKeyframe = false;
    }
    if (videoDecoder.decodeQueueSize > SOFT_DECODE_QUEUE) {
      diagnostics?.dropped(1);
      if (!avcc) {
        recoverDecoder("decoder-overload");
        return;
      }
      // Native IDRs are spaced by frame count, so an idle simulator may take
      // minutes to produce one. A new AVCC subscription forces a fresh IDR.
      closeDecoder();
      controller?.abort(DECODER_OVERLOAD);
      return;
    }
    try {
      videoDecoder.decode(
        new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp: pts ?? timestamp,
          data,
        }),
      );
      timestamp += FRAME_DURATION_US;
    } catch {
      recoverDecoder();
    }
  };

  const requestKeyframe = () => {
    if (platform === "android" && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "reset-video", ack: false }));
    }
  };

  const scheduleRetry = (
    channel: "video" | "input",
    run: () => void,
    delayMs: number = RETRY_DELAY_MS,
  ) => {
    if (stopped || retryTimers.has(channel)) return;
    retryTimers.set(
      channel,
      setTimeout(() => {
        retryTimers.delete(channel);
        run();
      }, delayMs),
    );
  };

  const handleUnauthorized = () => {
    stop();
    events.onUnauthorized();
    events.onInputConnected(false);
  };

  /** `keepFrame` leaves the painted frame up: serve-sim's seed JPEG can be older than it. */
  const readIosVideo = async (keepFrame = false) => {
    const lifecycle = generation;
    const feedGeneration = ++videoGeneration;
    const demuxer = new AvccDemuxer();
    const videoController = new AbortController();
    controller = videoController;
    const isCurrent = () =>
      !stopped &&
      generation === lifecycle &&
      videoGeneration === feedGeneration &&
      controller === videoController;
    let retryDetail: string | undefined;
    let reconnectReason = "stream-ended" as StreamReconnectReason;
    let leaseEnd: string | undefined;
    try {
      const response = await fetch(httpUrl(videoPath), {
        signal: videoController.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!isCurrent()) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      if (response.status === 409 && !target.panelId) {
        const locked = decodeTransportLocked(await response.json().catch(() => null));
        if (Option.isSome(locked)) {
          if (!isCurrent()) return;
          controller = null;
          void switchToWebRtc(
            resolve(msg("This browser cannot play this device's WebRTC stream.")),
            true,
          );
          return;
        }
      }
      // Simlock routes this path for as long as the lease lives, so a 404 means it ended.
      if (serveSimOnly && response.status === 404) {
        await response.body?.cancel();
        return fail(resolve(msg("This device is no longer available. Open it again to continue.")));
      }
      if (target.panelId && [400, 404, 405, 410].includes(response.status)) {
        await response.body?.cancel();
        setStatus(
          "error",
          resolve(msg("This Device Hub does not provide fixed Duo display feeds.")),
        );
        return;
      }
      if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
      const reader = response.body.getReader();
      for (;;) {
        // An AVCC body can stay open after its helper stops producing frames.
        const timer = setTimeout(() => {
          if (!isCurrent()) return;
          retryDetail = resolve(msg("Device stream stopped receiving video. Reconnecting…"));
          reconnectReason = "stalled";
          videoController.abort();
        }, DEVICE_STREAM_FIRST_FRAME_TIMEOUT_MS);
        videoReadTimer = timer;
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } finally {
          clearTimeout(timer);
          if (videoReadTimer === timer) videoReadTimer = null;
        }
        const { done, value } = result;
        if (!isCurrent()) return;
        if (done) break;
        for (const chunk of demuxer.push(value)) {
          if (videoController.signal.aborted) break;
          switch (chunk.type) {
            case "seed":
              if (keepFrame) break;
              void createImageBitmap(new Blob([chunk.payload as BlobPart], { type: "image/jpeg" }))
                .then((bitmap) => {
                  try {
                    if (isCurrent() && decodedVideoGeneration !== feedGeneration)
                      paint(bitmap, bitmap.width, bitmap.height, true);
                  } finally {
                    bitmap.close();
                  }
                })
                .catch(() => {});
              break;
            case "description": {
              awaitingKeyframe = true;
              const configured = await configureDecoder(
                {
                  codec: avcCodecString(chunk.payload),
                  description: chunk.payload,
                },
                isCurrent,
              );
              if (!isCurrent()) return;
              if (!configured) {
                await reader.cancel().catch(() => {});
                if (!isCurrent()) return;
                if (serveSimOnly)
                  setStatus(
                    "error",
                    resolve(
                      msg`This browser cannot decode this device's ${{ codec: avcCodecString(chunk.payload) }} stream.`,
                    ),
                  );
                else if (target.videoOnly)
                  setStatus(
                    "error",
                    resolve(
                      msg`This browser cannot decode the Duo panel's ${{ codec: avcCodecString(chunk.payload) }} stream.`,
                    ),
                  );
                else fallBackToMjpeg();
                return;
              }
              break;
            }
            case "keyframe":
            case "delta":
              decode(chunk.type === "keyframe", chunk.payload);
              break;
            case "end": {
              const end = decodeLeaseEnd(decoder.decode(chunk.payload));
              leaseEnd = Option.isSome(end) ? end.value.reason : "ended";
              break;
            }
          }
        }
      }
    } catch (cause) {
      if (!isCurrent()) return;
      // Only a stall, an overload or a decoder error aborts the current request.
      if (reconnectReason !== "stalled")
        reconnectReason = videoController.signal.aborted ? "decoder-error" : "network";
      retryDetail ??= (cause as Error).message;
    }
    if (isCurrent()) {
      if (leaseEnd !== undefined) return fail(leaseEnded(leaseEnd, resolve));
      controller = null;
      const overloaded = videoController.signal.reason === DECODER_OVERLOAD;
      diagnostics?.reconnected(overloaded ? "decoder-overload" : reconnectReason);
      videoController.abort();
      closeDecoder();
      if (overloaded) {
        // Only this decoder fell behind. Reporting a disconnect would blank the panel's status
        // and make a direct route give up its tunnel.
        const keep = keepFrame || firstFrame;
        awaitFrame();
        scheduleRetry("video", () => void readIosVideo(keep), decoderRecovery.nextDelayMs());
        return;
      }
      connecting(retryDetail);
      scheduleRetry("video", () => void readIosVideo());
    }
  };

  /**
   * serve-sim's helper only accepts HID and pushes its screen config once
   * screen capture is running, and the AVCC stream does not reliably start
   * it. Touching the MJPEG endpoint does; one aborted request is enough.
   */
  const primeIosHelper = async (session: number) => {
    const controller = new AbortController();
    primeController = controller;
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(httpUrl(`/helper/${device}/stream.mjpeg`), {
        signal: controller.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (stopped || generation !== session) return;
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      await response.body?.getReader().read();
    } catch {
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (primeController === controller) primeController = null;
    }
  };

  const probeStreamSettings = async (): Promise<WebRtcSettings | null> => {
    const probe = new AbortController();
    const timeout = setTimeout(() => probe.abort(), TRANSPORT_PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(httpUrl(`/api?device=${device}`), {
        signal: probe.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!response.ok) return null;
      const api = decodeServeSimApi(await response.json());
      if (Option.isNone(api)) return null;
      const settings = decodeWebRtcSettings(api.value.streamSettings ?? api.value.stream);
      return Option.isSome(settings) ? settings.value : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  /**
   * serve-sim can be locked to WebRTC (an Expo Simulator always is), and then
   * refuses AVCC and MJPEG; serve-emu advertises WebRTC the same way. An
   * unreadable answer keeps the default path.
   */
  const probeWebRtc = async () => {
    const settings = await probeStreamSettings();
    return settings?.transport === "webrtc" ? settings : null;
  };

  const webRtcUrl = (action: "offer" | "close") =>
    httpUrl(avcc ? `/helper/${device}/webrtc/${action}` : `/webrtc/${action}?device=${device}`);

  const closePeer = () => {
    const current = peer;
    if (!current) return;
    peer = null;
    current.offer.abort();
    current.connection.close();
    current.video.srcObject = null;
    current.video.remove();
    // Releases the capture session; best effort because the page may be unloading.
    void fetch(webRtcUrl("close"), {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: current.sessionId }),
      credentials: access.credentials ? "include" : "same-origin",
    }).catch(() => {});
  };

  const readWebRtc = async (settings: WebRtcSettings, previousFeed: number) => {
    // A status callback can retire or replace the feed before allocation.
    if (!isVideoCurrent(previousFeed)) return;
    const feedGeneration = ++videoGeneration;
    closePeer();
    if (!isVideoCurrent(feedGeneration)) return;
    const connection = new RTCPeerConnection({
      ...(settings.iceServers
        ? {
            iceServers: settings.iceServers.map((server) => ({
              ...server,
              urls: typeof server.urls === "string" ? server.urls : [...server.urls],
            })),
          }
        : {}),
      iceTransportPolicy: settings.iceTransportPolicy ?? "all",
    });
    // Frames only reach requestVideoFrameCallback from a video that is in the
    // document; it stays invisible because the sink paints them.
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("aria-hidden", "true");
    video.style.cssText =
      "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:0;top:0";
    document.body.append(video);
    const current = {
      connection,
      sessionId: webRtcSessionId(),
      video,
      offer: new AbortController(),
    };
    peer = current;
    const isCurrent = () => isVideoCurrent(feedGeneration) && peer === current;
    // After the first frame nothing else bounds a feed that stops: the peer
    // can sit `disconnected` with the last frame on the canvas. A long gap
    // between frames reconnects through the same path as a failed connection.
    let checksWithoutFrame = 0;
    let watchdog: ReturnType<typeof setInterval> | null = null;
    const clearWatchdog = () => {
      if (watchdog !== null) clearInterval(watchdog);
      watchdog = null;
    };
    const retry = (detail: string, reason?: "recovering") => {
      clearWatchdog();
      if (!isCurrent()) return;
      diagnostics?.reconnected("webrtc");
      closePeer();
      connecting(detail, reason);
      if (isVideoCurrent(feedGeneration))
        scheduleRetry("video", () => void readWebRtc(settings, feedGeneration));
    };
    const presentFrame = () => {
      if (!isCurrent()) {
        clearWatchdog();
        return;
      }
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        paint(video, video.videoWidth, video.videoHeight);
        checksWithoutFrame = 0;
        watchdog ??= setInterval(() => {
          if (!isCurrent()) return clearWatchdog();
          checksWithoutFrame++;
          if (checksWithoutFrame * WEBRTC_STALL_CHECK_MS >= WEBRTC_STALL_TIMEOUT_MS) {
            retry(resolve(msg("Device stream stalled. Reconnecting…")));
          }
        }, WEBRTC_STALL_CHECK_MS);
      }
      video.requestVideoFrameCallback(presentFrame);
    };
    const transceiver = connection.addTransceiver("video", { direction: "recvonly" });
    const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs ?? [];
    if (codecs.length > 0) {
      // serve-sim encodes H.264; other codecs stay as fallbacks it may refuse.
      transceiver.setCodecPreferences([
        ...codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264"),
        ...codecs.filter((codec) => codec.mimeType.toLowerCase() !== "video/h264"),
      ]);
    }
    connection.ontrack = (event) => {
      if (!isCurrent()) return;
      iceGatheringDeadlineMs = ICE_GATHERING_TIMEOUT_MS;
      video.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void video.play().catch(() => {});
      video.requestVideoFrameCallback(presentFrame);
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed")
        retry(resolve(msg("Device stream connection failed. Reconnecting…")));
    };
    try {
      await connection.setLocalDescription(await connection.createOffer());
      const gathered = await new Promise<boolean>((resolve) => {
        if (connection.iceGatheringState === "complete") return resolve(true);
        const timer = setTimeout(() => done(false), iceGatheringDeadlineMs);
        function done(complete: boolean) {
          clearTimeout(timer);
          connection.removeEventListener("icegatheringstatechange", changed);
          resolve(complete);
        }
        function changed() {
          if (connection.iceGatheringState === "complete") done(true);
        }
        connection.addEventListener("icegatheringstatechange", changed);
      });
      if (!isCurrent()) return;
      // serve-sim takes all candidates in the offer; later candidates never trickle.
      // Cloud simulators need a reflexive or relay candidate, so retry incomplete offers with
      // longer deadlines up to the bound, then send what was gathered.
      const sdp = connection.localDescription?.sdp ?? "";
      if (
        !gathered &&
        !/^a=candidate:.* typ (?:srflx|relay)\b/m.test(sdp) &&
        iceGatheringDeadlineMs < ICE_GATHERING_MAX_TIMEOUT_MS
      ) {
        iceGatheringDeadlineMs = Math.min(iceGatheringDeadlineMs * 2, ICE_GATHERING_MAX_TIMEOUT_MS);
        return retry(
          resolve(msg("Device stream found no network candidates yet. Retrying…")),
          "recovering",
        );
      }
      const response = await fetch(webRtcUrl("offer"), {
        method: "POST",
        signal: current.offer.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "offer",
          sdp: connection.localDescription?.sdp,
          sessionId: current.sessionId,
          codec: "h264",
        }),
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!isCurrent()) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      // 409: another viewer is still negotiating with this simulator.
      if (!response.ok) {
        // Any other refusal means this serve-sim will not stream WebRTC.
        if (mjpegIfWebRtcStalls && response.status !== 409) return webRtcToMjpeg();
        return retry(
          resolve(msg`Device stream offer failed (${{ status: response.status }}). Retrying…`),
          response.status === 409 ? "recovering" : undefined,
        );
      }
      const answer = decodeWebRtcAnswer(await response.json());
      if (!isCurrent()) return;
      if (Option.isNone(answer))
        return retry(resolve(msg("Device stream returned an invalid answer. Retrying…")));
      await connection.setRemoteDescription(answer.value);
    } catch (cause) {
      retry((cause as Error).message);
    }
  };

  const webRtcToMjpeg = () => {
    mjpegIfWebRtcStalls = false;
    videoGeneration++;
    closePeer();
    clearTimeout(retryTimers.get("video"));
    retryTimers.delete("video");
    clearFrameTimer();
    fallBackToMjpeg();
  };

  const startIosWithoutWebCodecs = async () => {
    const feed = videoGeneration;
    if (typeof RTCPeerConnection === "undefined" || target.preferMjpeg || target.panelId)
      return fallBackToMjpeg();
    // serve-sim answers WebRTC offers whatever transport /api reports; a
    // hub started without `--transport` reports "http" and may still carry
    // ICE servers.
    const settings = (await probeStreamSettings()) ?? {};
    if (!isVideoCurrent(feed)) return;
    // A host that reports "webrtc" refuses MJPEG, so only the others get the fallback.
    mjpegIfWebRtcStalls = settings.transport !== "webrtc";
    // After the probe, give ICE retries, capture preparation, and the first frame one full window.
    clearFrameTimer();
    connecting();
    if (!isVideoCurrent(feed)) return;
    // A restart can follow an MJPEG fallback that left the canvas hidden.
    if (mjpeg) {
      mjpeg = false;
      releaseImage?.();
      releaseImage = null;
    }
    events.onCanvasVideo?.();
    void readWebRtc(settings, feed);
  };

  /**
   * Called once AVCC or MJPEG was refused. `locked` means serve-sim already
   * said it streams WebRTC only, so a missing /api answer still switches.
   */
  const switchToWebRtc = async (failure: string, locked: boolean) => {
    if (stopped) return;
    const feed = videoGeneration;
    if (typeof RTCPeerConnection === "undefined") return fail(failure);
    const settings = (await probeWebRtc()) ?? (locked ? { transport: "webrtc" as const } : null);
    if (!isVideoCurrent(feed)) return;
    if (!settings) return fail(failure);
    diagnostics?.fellBack("to-webrtc");
    if (mjpeg) {
      mjpeg = false;
      releaseImage?.();
      releaseImage = null;
      events.onCanvasVideo?.();
      if (!isVideoCurrent(feed)) return;
    }
    // MJPEG may have shown frames already: say the stream is connecting again
    // rather than leave a blank canvas until the first WebRTC frame.
    connecting(resolve(msg("Switching to WebRTC.")), "recovering");
    void readWebRtc(settings, feed);
  };

  const startDuoVideo = (panels: DuoPanelSinks) => {
    for (const panel of panelClients) panel.stop();
    // Physical handoff elects a native surface. Fixed-panel encoders can keep
    // an inactive shutdown frame after election, so this build uses one active
    // feed instead of decoding a third stream alongside the two fixed feeds.
    const ids = screen?.supportsPhysicalOrientation ? ([null] as const) : ([1, 3] as const);
    panelClients = ids.map((id) => {
      const output = id === 1 ? panels.cover : panels.inner;
      return createDeviceStreamClient(
        { ...target, ...(id === null ? {} : { panelId: id }), videoOnly: true },
        {
          present(source, width, height) {
            if (id === null) {
              return sink.present(source, width, height);
            }
            // An inactive native LCD can emit its shutdown black frame. Retain its last useful image.
            if (screen?.screenId !== id) return true;
            const retained = output.present(source, width, height);
            const primary = sink.present(source, width, height);
            return retained && primary;
          },
        },
        {
          onStatus: (status, detail) => {
            if (status === "error") events.onDuoUnavailable?.(detail);
            else if (status === "streaming") frameReceived();
          },
          onScreen: () => {},
          onInputConnected: () => {},
          onMjpegFallback: () => {},
          onUnauthorized: handleUnauthorized,
        },
      );
    });
    for (const panel of panelClients) {
      panel.setDiagnostics(diagnostics);
      panel.start();
    }
  };

  const connectIosInput = async () => {
    if (stopped) return;
    const session = generation;
    if (!serveSimOnly) await primeIosHelper(session);
    if (stopped || generation !== session) return;
    const ws = new WebSocket(wsUrl(`/helper/ws?device=${device}`));
    let opened = false;
    ws.binaryType = "arraybuffer";
    socket = ws;
    iosInputAdmitted = false;
    iosInputUnavailable = undefined;
    // The WebSocket upgrade can succeed without the helper ever admitting input.
    // Reuse the normal close/retry path and leave healthy video alone.
    const waitForAdmission = () => {
      if (admissionTimer !== undefined || iosInputAdmitted || iosInputUnavailable) return;
      admissionTimer = setTimeout(() => {
        if (socket === ws && !stopped) ws.close();
      }, INPUT_ADMISSION_TIMEOUT_MS);
    };
    ws.onopen = () => {
      if (socket !== ws || stopped) return;
      opened = true;
      waitForAdmission();
    };
    ws.onmessage = (event) => {
      if (stopped || socket !== ws) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(event.data);
      if (socket !== ws || stopped || bytes.length < 1) return;
      if (bytes[0] === IOS_TAG_INPUT_ADMITTED) {
        iosInputAdmitted = true;
        clearAdmissionTimer();
        if (!target.requireLiveReadiness || iosInputUnavailable !== undefined)
          events.onInputConnected(iosInputReady());
        return;
      }
      try {
        const payload: unknown = JSON.parse(decoder.decode(bytes.subarray(1)));
        if (bytes[0] === 0x90) {
          const reply = decodeControlReply(payload);
          if (Option.isSome(reply)) duoControl.receive(reply.value);
        } else if (bytes[0] === IOS_TAG_PASTE_DONE) {
          simulatorPaste.receive(payload);
        } else if (bytes[0] === IOS_TAG_SCREEN_CONFIG) {
          const config = decodeScreenConfig(payload);
          if (Option.isSome(config)) {
            iosInputUnavailable = config.value.inputUnavailable === true;
            if (iosInputUnavailable) {
              clearAdmissionTimer();
              touchMoves.discard();
            } else if (opened) waitForAdmission();
            const previous = screen;
            screen = readScreenConfig(config.value);
            const physicalRotation = duoPhysicalRotation(screen.physicalOrientation);
            if (
              physicalRotation &&
              physicalRotation !== duoPhysicalRotation(previous?.physicalOrientation)
            )
              rotationCursor = physicalRotation;
            else if (
              !screen.physicalOrientation &&
              screen.hingePose &&
              screen.hingePose !== previous?.hingePose
            )
              rotationCursor = screen.hingePose === "laptop" ? "landscape_left" : "portrait";
            else if (!physicalRotation && screen.orientation !== previous?.orientation)
              rotationCursor = screen.orientation;
            panelSinks?.onScreen?.(screen);
            events.onScreen(screen);
            events.onInputConnected(
              iosInputReady(),
              iosInputUnavailable ? resolve(msg("Simulator input is unavailable")) : undefined,
            );
            if (stopped) return;
            // A surface election can leave an existing decoder on the former
            // encoder description. Reopen only video to acquire the elected
            // surface's seed and codec configuration; HID and the viewer stay.
            if (
              panelSinks &&
              screen.supportsPhysicalOrientation &&
              previous &&
              screen.screenId !== previous.screenId
            )
              startDuoVideo(panelSinks);
            if (pendingOrientation) {
              const receipt = pendingOrientation;
              pendingOrientation = null;
              duoControl.receive({
                requestId: receipt.requestId,
                ok: true,
              });
            }
          }
        }
      } catch {}
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      clearAdmissionTimer();
      socket = null;
      touchMoves.discard();
      simulatorPaste.disconnect();
      iosInputAdmitted = false;
      duoControl.clear();
      rotationCursor = null;
      if (stopped) return;
      if (event.code === 4001) return fail(leaseEnded(event.reason || "ended", resolve));
      // A rejected HTTP upgrade surfaces as 1006, including an expired stream ticket.
      if (
        event.code === 1008 ||
        event.code === 4401 ||
        (event.code === 1006 && !opened && access.query.wsTicket)
      )
        return handleUnauthorized();
      events.onInputConnected(
        false,
        event.reason || (event.code === 1006 ? "input socket refused" : `closed ${event.code}`),
      );
      scheduleRetry("input", () => void connectIosInput());
    };
    ws.onerror = () => ws.close();
  };

  /** `inputOnly` keeps a socket for input beside a WebRTC feed, so its reconnects leave video alone. */
  const connectAndroid = (inputOnly = false) => {
    if (stopped) return;
    const ws = new WebSocket(
      wsUrl(`/ws?device=${device}&${inputOnly ? "video=0" : "frame-meta=1"}`),
    );
    let opened = false;
    ws.binaryType = "arraybuffer";
    socket = ws;
    ws.onopen = () => {
      if (stopped || socket !== ws) return;
      opened = true;
      if (!inputOnly) connecting();
      events.onInputConnected(true);
    };
    ws.onmessage = (event) => {
      if (stopped || socket !== ws || inputOnly) return;
      if (typeof event.data === "string") {
        // The encoder restarts at a new size when the device rotates; the
        // next keyframe carries a fresh SPS, so the decoder is rebuilt from it.
        if (isVideoSessionMessage(event.data)) {
          rebuildAndroidVideo();
        }
        return;
      }
      if (!(event.data instanceof ArrayBuffer) || retryTimers.has("video")) return;
      const packet = parseSemuPacket(event.data);
      const needsScan =
        packet.isKey === null ||
        (packet.isKey && (!videoDecoder || videoDecoder.state !== "configured"));
      const scanned = needsScan ? scanAccessUnit(packet.data) : null;
      const isKey = packet.isKey ?? scanned?.isKey ?? false;
      if (scanned?.sps && (!videoDecoder || videoDecoder.state !== "configured")) {
        if (configuring) return;
        configuring = true;
        const epoch = decoderEpoch;
        const isCurrent = () => !stopped && socket === ws;
        void configureDecoder({ codec: avcCodecString(scanned.sps) }, isCurrent).then(
          (configured) => {
            if (!isCurrent() || epoch !== decoderEpoch) return;
            configuring = false;
            awaitingKeyframe = true;
            if (configured) requestKeyframe();
          },
        );
        return;
      }
      if (!videoDecoder || videoDecoder.state !== "configured") {
        if (!isKey) requestKeyframe();
        return;
      }
      decode(isKey, packet.data, packet.timestamp);
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      touchMoves.discard();
      closeDecoder();
      if (stopped) return;
      if (
        event.code === 1008 ||
        event.code === 4401 ||
        (event.code === 1006 && !opened && access.query.wsTicket)
      )
        return handleUnauthorized();
      events.onInputConnected(false, event.reason || `closed ${event.code}`);
      if (!inputOnly) {
        clearTimeout(retryTimers.get("video"));
        retryTimers.delete("video");
        diagnostics?.reconnected("network");
        configuring = false;
        rebuildingAndroidDecoder = false;
        connecting(event.reason || undefined);
      }
      // A full socket re-probes, so one failed /api read does not pin SEMU on a WebRTC host.
      scheduleRetry("input", () => (inputOnly ? connectAndroid(true) : void startAndroid()));
    };
    ws.onerror = () => ws.close();
  };

  const startAndroid = async () => {
    const feed = videoGeneration;
    const settings = await probeWebRtc();
    if (!isVideoCurrent(feed)) return;
    if (settings) {
      if (typeof RTCPeerConnection === "undefined")
        return fail(resolve(msg("This browser cannot receive the device's WebRTC stream.")));
      if (!target.videoOnly) connectAndroid(true);
      void readWebRtc(settings, feed);
    } else if (useWebCodecs) connectAndroid();
    else
      fail(resolve(msg("This browser cannot decode the Android stream (WebCodecs unavailable).")));
  };

  const start = () => {
    if (!stopped) return;
    stopped = false;
    generation++;
    configuring = false;
    rebuildingAndroidDecoder = false;
    iosInputAdmitted = false;
    iosInputUnavailable = undefined;
    connecting();
    if (serveSimOnly) {
      if (!target.videoOnly) void connectIosInput();
      if (useWebCodecs) void readIosVideo();
      else
        fail(
          resolve(msg("This browser cannot decode this device's stream (WebCodecs unavailable).")),
        );
    } else if (platform === "ios") {
      if (!target.videoOnly) void connectIosInput();
      if (useWebCodecs) void readIosVideo();
      else void startIosWithoutWebCodecs();
    } else void startAndroid();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    generation++;
    videoGeneration++;
    duoControl.clear();
    rotationCursor = null;
    for (const panel of panelClients) panel.stop();
    panelClients = [];
    panelSinks = null;
    mjpeg = false;
    mjpegIfWebRtcStalls = false;
    clearFrameTimer();
    if (videoReadTimer !== null) clearTimeout(videoReadTimer);
    videoReadTimer = null;
    releaseImage?.();
    releaseImage = null;
    mjpegImage = null;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    clearAdmissionTimer();
    primeController?.abort();
    primeController = null;
    controller?.abort();
    controller = null;
    closePeer();
    touchMoves.discard();
    simulatorPaste.disconnect();
    const discarded = socket;
    socket = null;
    discarded?.close();
    closeDecoder();
  };

  const getReadyInputSocket = () => {
    if (stopped || (avcc && !iosInputReady()) || socket?.readyState !== WebSocket.OPEN) return null;
    return socket;
  };

  const write = (payload: Uint8Array<ArrayBuffer> | string) => {
    const readySocket = getReadyInputSocket();
    if (!readySocket) return false;
    readySocket.send(payload);
    return true;
  };

  const send = (payload: Uint8Array<ArrayBuffer> | string) => {
    touchMoves.flush();
    return write(payload);
  };

  const sendTouchPayload = (
    phase: "begin" | "move" | "end",
    payload: Uint8Array<ArrayBuffer> | string,
  ) => (phase === "move" ? touchMoves.move(payload) : send(payload));

  const rawPoint = (x: number, y: number) => {
    // serve-sim streams the raw framebuffer; rotated devices need input
    // remapped into that raw space.
    if (platform !== "ios" || !screen || screen.width > screen.height) return { x, y };
    switch (screen.orientation) {
      case "landscape_left":
        return { x: y, y: 1 - x };
      case "landscape_right":
        return { x: 1 - y, y: x };
      case "portrait_upside_down":
        return { x: 1 - x, y: 1 - y };
      default:
        return { x, y };
    }
  };

  const currentTransport = () => {
    if (stopped) return null;
    if (mjpeg) return "mjpeg";
    if (peer) return "webrtc";
    return avcc ? "h264-http" : "h264-websocket";
  };

  return {
    start,
    stop,
    isVideoReady: () => !stopped && firstFrame && (!mjpeg || hasMjpegFrame(mjpegImage)),
    isInputReady: () => getReadyInputSocket() !== null,
    setMjpegImage,
    setDiagnostics(next) {
      diagnostics = next;
      if (!target.videoOnly) next?.attach(currentTransport);
      for (const panel of panelClients) panel.setDiagnostics(next);
    },
    controlDuo: duoControl.enqueue,
    sendRawTouch: (phase, x, y) => {
      if (platform === "ios")
        sendTouchPayload(phase, taggedJson(IOS_MSG_TOUCH, { type: phase, x, y }));
    },
    setDuoPanels(panels) {
      if (platform !== "ios" || target.videoOnly || stopped || panelSinks === panels) return;
      if (panels && !screen?.supportsHingeAngle) return;
      panelSinks = panels;
      videoGeneration++;
      controller?.abort();
      controller = null;
      closePeer();
      // The main feed it replaces must not time out, or fall back, under the new owner.
      mjpegIfWebRtcStalls = false;
      clearFrameTimer();
      closeDecoder();
      const retry = retryTimers.get("video");
      if (retry) clearTimeout(retry);
      retryTimers.delete("video");
      for (const panel of panelClients) panel.stop();
      panelClients = [];
      if (!panels) {
        connecting();
        if (useWebCodecs) void readIosVideo();
        else void startIosWithoutWebCodecs();
        return;
      }
      startDuoVideo(panels);
    },
    sendTouch: (phase, x, y) => {
      if (avcc) {
        sendTouchPayload(phase, taggedJson(IOS_MSG_TOUCH, { type: phase, ...rawPoint(x, y) }));
        return;
      }
      const action = phase === "begin" ? "down" : phase === "move" ? "move" : "up";
      sendTouchPayload(phase, JSON.stringify({ type: "touch", action, x, y }));
    },
    sendKey: (event, phase) => {
      if (avcc) {
        const usage = hidUsageForCode(event.code);
        if (usage !== null) send(taggedJson(IOS_MSG_KEY, { type: phase, usage }));
        return;
      }
      if (phase !== "down") return;
      if (event.key === "Escape") return send(JSON.stringify({ type: "back" }));
      const keycode = ANDROID_KEYCODE_BY_KEY[event.key];
      if (keycode !== undefined) return send(JSON.stringify({ type: "key", keycode }));
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
        send(JSON.stringify({ type: "text", text: event.key }));
      }
    },
    sendText: async (text) => {
      // Only expo-device-hub is known to answer the paste message; a Simlock lease may drop it.
      if (serveSimOnly) return "unsupported";
      if (avcc) return simulatorPaste.send(text);
      const chunks: string[] = [];
      let chunk = "";
      let chunkBytes = 0;
      for (const character of text) {
        const characterBytes = utf8ByteLength(character.codePointAt(0)!);
        if (chunkBytes + characterBytes > ANDROID_MAX_TEXT_BYTES) {
          chunks.push(chunk);
          if (chunks.length >= ANDROID_MAX_TEXT_CHUNKS) return "too-long";
          chunk = "";
          chunkBytes = 0;
        }
        chunk += character;
        chunkBytes += characterBytes;
      }
      if (chunk.length > 0) chunks.push(chunk);
      try {
        for (const part of chunks) {
          if (!send(JSON.stringify({ type: "text", text: part }))) return "disconnected";
        }
      } catch {
        return "disconnected";
      }
      return null;
    },
    pressButton: (pressed) => {
      const now = Date.now();
      const doubleHome = pressed === "home" && now - lastHomePress < HOME_DOUBLE_TAP_MS;
      lastHomePress = pressed === "home" && !doubleHome ? now : -Infinity;
      const button = doubleHome ? "appSwitcher" : pressed;
      if (avcc) {
        const name =
          button === "home"
            ? "home"
            : button === "appSwitcher" || button === "recents"
              ? "app_switcher"
              : button === "power"
                ? "lock"
                : button === "back" && platform === "android"
                  ? "back"
                  : null;
        if (name) send(taggedJson(IOS_MSG_BUTTON, { button: name }));
        return;
      }
      const type = button === "appSwitcher" ? "recents" : button;
      if (type === "home" || type === "back" || type === "recents" || type === "power") {
        send(JSON.stringify({ type }));
      }
    },
    rotate: () => {
      if (platform !== "ios") return;
      const current = screen?.supportsHingeAngle
        ? (rotationCursor ?? screen.orientation)
        : (screen?.orientation ?? "portrait");
      const next =
        IOS_ORIENTATIONS[(IOS_ORIENTATIONS.indexOf(current) + 1) % IOS_ORIENTATIONS.length]!;
      if (screen?.supportsHingeAngle) {
        rotationCursor = next;
        duoControl.enqueue({ control: "orientation", value: next });
      } else send(taggedJson(IOS_MSG_ORIENTATION, { orientation: next }));
    },
    setOrientation: (orientation) => {
      if (platform === "ios") send(taggedJson(IOS_MSG_ORIENTATION, { orientation }));
    },
  };
}
