import type { Rectangle } from "electron";

import { FOCUS_DISPLAY_CHANNELS as channels } from "./channels.ts";
import {
  classifyFocusDisplay,
  isSameFocusDisplayInfo,
  type DisplayLike,
  type FocusDisplayInfo,
} from "./detect.ts";

export type FocusDisplayWindowEvent =
  | "move"
  | "resize"
  | "enter-full-screen"
  | "leave-full-screen"
  | "closed";

export type FocusDisplayScreenEvent =
  | "display-metrics-changed"
  | "display-added"
  | "display-removed";

interface FocusDisplayWindowLike {
  readonly isDestroyed: () => boolean;
  readonly getBounds: () => Rectangle;
  readonly webContents: {
    readonly id: number;
    readonly isDestroyed: () => boolean;
    readonly send: (channel: string, ...args: unknown[]) => void;
  };
  readonly on: (event: FocusDisplayWindowEvent, listener: () => void) => void;
  readonly removeListener: (event: FocusDisplayWindowEvent, listener: () => void) => void;
}

interface FocusDisplayScreenLike {
  readonly getDisplayMatching: (rect: Rectangle) => DisplayLike;
  readonly getPrimaryDisplay: () => DisplayLike;
  readonly on: (event: FocusDisplayScreenEvent, listener: () => void) => void;
  readonly removeListener: (event: FocusDisplayScreenEvent, listener: () => void) => void;
}

interface FocusDisplayIpcEventLike {
  readonly sender: { readonly id: number };
  returnValue: unknown;
}

interface FocusDisplayIpcLike {
  readonly on: (channel: string, listener: (event: FocusDisplayIpcEventLike) => void) => void;
  readonly removeListener: (
    channel: string,
    listener: (event: FocusDisplayIpcEventLike) => void,
  ) => void;
}

export interface FocusDisplayHostOptions {
  readonly main: FocusDisplayWindowLike;
  readonly screen: FocusDisplayScreenLike;
  readonly ipc: FocusDisplayIpcLike;
}

const WINDOW_EVENTS = ["move", "resize", "enter-full-screen", "leave-full-screen"] as const;
const SCREEN_EVENTS = ["display-metrics-changed", "display-added", "display-removed"] as const;

/**
 * Tracks which display holds the main desktop window so Focus Mode can distinguish a built-in
 * laptop screen from an external monitor and update live when the window moves between them.
 */
export class FocusDisplayHost {
  private readonly main: FocusDisplayWindowLike;
  private readonly screen: FocusDisplayScreenLike;
  private readonly ipc: FocusDisplayIpcLike;
  private disposed = false;
  private lastPublished: FocusDisplayInfo;

  private readonly handleGet = (event: FocusDisplayIpcEventLike) => {
    if (this.disposed || this.main.isDestroyed()) return;
    if (event.sender.id !== this.main.webContents.id) return;
    const current = this.readCurrent();
    this.lastPublished = current;
    event.returnValue = current;
  };

  private readonly publishIfChanged = () => {
    if (this.disposed || this.main.isDestroyed() || this.main.webContents.isDestroyed()) return;
    const next = this.readCurrent();
    if (isSameFocusDisplayInfo(this.lastPublished, next)) return;
    this.lastPublished = next;
    this.main.webContents.send(channels.change, next);
  };

  private readonly handleClosed = () => {
    this.dispose();
  };

  constructor(options: FocusDisplayHostOptions) {
    this.main = options.main;
    this.screen = options.screen;
    this.ipc = options.ipc;
    this.lastPublished = this.readCurrent();

    this.ipc.on(channels.get, this.handleGet);
    for (const event of WINDOW_EVENTS) {
      this.main.on(event, this.publishIfChanged);
    }
    this.main.on("closed", this.handleClosed);
    for (const event of SCREEN_EVENTS) {
      this.screen.on(event, this.publishIfChanged);
    }
  }

  readCurrent(): FocusDisplayInfo {
    if (this.main.isDestroyed()) return { isLaptopDisplay: false, displayWidth: 0 };
    try {
      const display =
        this.screen.getDisplayMatching(this.main.getBounds()) ?? this.screen.getPrimaryDisplay();
      return classifyFocusDisplay(display);
    } catch {
      return { isLaptopDisplay: false, displayWidth: 0 };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ipc.removeListener(channels.get, this.handleGet);
    if (!this.main.isDestroyed()) {
      for (const event of WINDOW_EVENTS) {
        this.main.removeListener(event, this.publishIfChanged);
      }
      this.main.removeListener("closed", this.handleClosed);
    }
    for (const event of SCREEN_EVENTS) {
      this.screen.removeListener(event, this.publishIfChanged);
    }
  }
}
