import { createCanvasFrameSink } from "@t3tools/client-runtime/device/frame";
import type { DuoControlState } from "@t3tools/client-runtime/device/duo-control";
import {
  createDeviceStreamClient,
  type DeviceScreenSize,
  type DeviceStreamClient,
  type DeviceStreamStatus,
} from "@t3tools/client-runtime/device/stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DevicePlatform } from "@t3tools/contracts/device";
import type { M } from "gt-react";
import * as Atom from "effect/reactivity/Atom";

import { refreshDeviceHubAccess } from "~/state/device";
import { deviceStreamScreenAtom } from "./deviceStreamScreen";

export interface DeviceStreamState {
  readonly status: DeviceStreamStatus;
  readonly detail: string | undefined;
  /** A frame arrived during this session, so a reconnect can keep showing it. */
  readonly hasFrame: boolean;
  readonly screen: DeviceScreenSize | null;
  readonly mjpegUrl: string | null;
  readonly input: { readonly connected: boolean; readonly detail?: string };
  readonly duoControl: DuoControlState;
  readonly phoneUnavailable: boolean;
}

export interface DeviceStreamSession {
  readonly stream: DeviceStreamClient;
  /** The stream draws here; the view mounts it and the 3D viewers sample it. */
  readonly canvas: HTMLCanvasElement;
  /** The same multipart connection can continue when a warmed session becomes visible. */
  readonly image: HTMLImageElement;
  readonly setFrameListener: (listener: (() => void) | null) => void;
  /** Called when the hub rejects a Duo control, so the 3D viewer drops its optimistic pose. */
  readonly setControlRejectedListener: (listener: (() => void) | null) => void;
  readonly markPhoneUnavailable: () => void;
  readonly reconnect: () => void;
  readonly state: DeviceStreamState;
}

export interface DeviceStreamLifecycle {
  readonly bind: (retire: () => void, reveal: () => void) => () => void;
  readonly isSelected?: () => boolean;
  readonly report: (
    channel: "video" | "input",
    connected: boolean,
    detail?: string,
    isReady?: () => boolean,
  ) => void;
  readonly videoRecovering?: () => void;
  readonly unauthorized: () => void;
}

export interface DeviceStreamKey {
  readonly resolve: M;
  readonly environmentId: EnvironmentId;
  readonly hostId: string;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly access: DeviceHubAccess;
  /** See `DeviceStreamTarget.serveSimOnly`. */
  readonly serveSimOnly: boolean;
  /** Each mounted view owns its own client: one canvas cannot be in two places. */
  readonly viewId: string;
  readonly lifecycle?: DeviceStreamLifecycle;
}

export const IDLE_DEVICE_STREAM_STATE: DeviceStreamState = {
  status: "connecting",
  detail: undefined,
  hasFrame: false,
  screen: null,
  mjpegUrl: null,
  input: { connected: false },
  duoControl: { pending: false, requested: null, error: null },
  phoneUnavailable: false,
};

/** A device's video and input connection, live while a view reads it. */
export const deviceStreamSessionAtom = Atom.family((key: DeviceStreamKey) =>
  Atom.make((get): DeviceStreamSession => {
    const screenAtom = deviceStreamScreenAtom(key.viewId);
    const canvas = document.createElement("canvas");
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    const image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    image.style.width = "100%";
    image.style.height = "100%";
    image.style.objectFit = "contain";
    let frameListener: (() => void) | null = null;
    let controlRejectedListener: (() => void) | null = null;
    let state = IDLE_DEVICE_STREAM_STATE;
    let session: DeviceStreamSession;
    let active = true;
    let ownsScreen = key.lifecycle?.isSelected?.() ?? true;
    const update = (patch: Partial<DeviceStreamState>) => {
      if (!active) return;
      state = { ...state, ...patch };
      session = { ...session, state };
      get.setSelf(session);
    };
    const client = createDeviceStreamClient(
      {
        platform: key.platform,
        deviceId: key.deviceId,
        access: key.access,
        serveSimOnly: key.serveSimOnly,
        requireLiveReadiness: !ownsScreen,
      },
      createCanvasFrameSink(canvas, () => frameListener?.()),
      {
        onDuoControl: (duoControl) => {
          if (!active) return;
          if (duoControl.error && duoControl.error !== state.duoControl.error)
            controlRejectedListener?.();
          update({ duoControl });
        },
        onDuoUnavailable: () => update({ phoneUnavailable: true }),
        onStatus: (status, detail, reason) => {
          if (!active) return;
          if (reason === "recovering") key.lifecycle?.videoRecovering?.();
          else {
            key.lifecycle?.report(
              "video",
              status === "streaming",
              status === "error" ? (detail ?? "Video failed") : detail,
              client.isVideoReady,
            );
          }
          update({ status, detail, ...(status === "streaming" ? { hasFrame: true } : {}) });
        },
        onVideoRecovering: () => {
          if (active) key.lifecycle?.videoRecovering?.();
        },
        onScreen: (screen) => {
          if (!active) return;
          if (ownsScreen) get.set(screenAtom, screen);
          update({ screen });
        },
        onUnauthorized: () => {
          if (!active) return;
          if (key.lifecycle) key.lifecycle.unauthorized();
          else refreshDeviceHubAccess(key.environmentId);
        },
        onMjpegFallback: (mjpegUrl) => {
          if (!active) return;
          update({ mjpegUrl });
          client.setMjpegImage(image);
        },
        onCanvasVideo: () => {
          if (!active) return;
          client.setMjpegImage(null);
          update({ mjpegUrl: null });
        },
        onInputConnected: (connected, detail) => {
          if (!active) return;
          update({ input: { connected, ...(detail ? { detail } : {}) } });
          key.lifecycle?.report("input", connected, detail, client.isInputReady);
        },
      },
      key.resolve,
    );
    session = {
      stream: client,
      canvas,
      image,
      setFrameListener: (listener) => {
        frameListener = active ? listener : null;
      },
      setControlRejectedListener: (listener) => {
        controlRejectedListener = active ? listener : null;
      },
      markPhoneUnavailable: () => update({ phoneUnavailable: true }),
      reconnect: () => {
        if (!active) return;
        client.stop();
        update({ phoneUnavailable: false, mjpegUrl: null });
        client.start();
      },
      state,
    };
    const retire = () => {
      if (!active) return;
      active = false;
      frameListener = null;
      controlRejectedListener = null;
      state = IDLE_DEVICE_STREAM_STATE;
      session = { ...session, state };
      get.setSelf(session);
      client.stop();
      // Registry disposal removes all nodes before finalizers; no screen remains to clear.
      if (ownsScreen && get.registry.getNodes().has(screenAtom)) get.registry.set(screenAtom, null);
    };
    const unbind = key.lifecycle?.bind(retire, () => {
      if (!active) return;
      ownsScreen = true;
      get.set(screenAtom, state.screen);
    });
    get.addFinalizer(() => {
      retire();
      unbind?.();
    });
    if (active) client.start();
    return session;
  }).pipe(Atom.withLabel(`device-stream:${key.platform}:${key.deviceId}`)),
);
