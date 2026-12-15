import { describe, expect, it, vi } from "vite-plus/test";

import { FOCUS_DISPLAY_CHANNELS } from "./channels.ts";
import {
  classifyFocusDisplay,
  LAPTOP_INTERNAL_DISPLAY_MAX_WIDTH,
  parseFocusDisplayInfo,
  type DisplayLike,
} from "./detect.ts";
import { FocusDisplayHost } from "./host.ts";

function createFakeEmitter<Args extends ReadonlyArray<unknown> = []>() {
  const listeners = new Map<string, Set<(...args: Args) => void>>();
  return {
    on(event: string, listener: (...args: Args) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener(event: string, listener: (...args: Args) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: Args) {
      const current = listeners.get(event);
      if (!current) return;
      for (const listener of Array.from(current)) {
        listener(...args);
      }
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

describe("classifyFocusDisplay", () => {
  it.each([
    { label: "13-inch MacBook Air", internal: true, width: 1440, expected: true },
    { label: "14-inch MacBook Pro default", internal: true, width: 1512, expected: true },
    { label: "14-inch MacBook Pro More Space", internal: true, width: 1800, expected: true },
    { label: "16-inch MacBook Pro default", internal: true, width: 1728, expected: true },
    { label: "16-inch MacBook Pro More Space", internal: true, width: 2056, expected: true },
    {
      label: "laptop ceiling boundary",
      internal: true,
      width: LAPTOP_INTERNAL_DISPLAY_MAX_WIDTH,
      expected: true,
    },
    { label: "24-inch iMac internal panel", internal: true, width: 2240, expected: false },
    { label: "27-inch iMac internal panel", internal: true, width: 2560, expected: false },
    { label: "external 1080p monitor", internal: false, width: 1920, expected: false },
    { label: "external 27-inch monitor", internal: false, width: 2560, expected: false },
    { label: "external ultrawide monitor", internal: false, width: 3440, expected: false },
    { label: "small external display", internal: false, width: 1512, expected: false },
  ])("classifies $label correctly", ({ internal, width, expected }) => {
    expect(classifyFocusDisplay({ internal, bounds: { width } })).toEqual({
      isLaptopDisplay: expected,
      displayWidth: width,
    });
  });

  it("handles missing or non-finite display bounds safely", () => {
    expect(classifyFocusDisplay(null)).toEqual({ isLaptopDisplay: false, displayWidth: 0 });
    expect(classifyFocusDisplay({ internal: true, bounds: { width: Number.NaN } })).toEqual({
      isLaptopDisplay: false,
      displayWidth: 0,
    });
  });
});

describe("parseFocusDisplayInfo", () => {
  it("accepts valid display info and rejects malformed payloads", () => {
    expect(parseFocusDisplayInfo({ isLaptopDisplay: true, displayWidth: 1512 })).toEqual({
      isLaptopDisplay: true,
      displayWidth: 1512,
    });
    expect(parseFocusDisplayInfo(null)).toBeNull();
    expect(parseFocusDisplayInfo({ isLaptopDisplay: "yes", displayWidth: 1512 })).toBeNull();
    expect(parseFocusDisplayInfo({ isLaptopDisplay: true, displayWidth: Number.NaN })).toBeNull();
  });
});

describe("FocusDisplayHost", () => {
  it("serves sync reads for its own window and pushes live updates when moving between displays", () => {
    const windowEmitter = createFakeEmitter();
    const screenEmitter = createFakeEmitter();
    const ipcEmitter =
      createFakeEmitter<[{ readonly sender: { readonly id: number }; returnValue: unknown }]>();
    const send = vi.fn();
    let currentDisplay: DisplayLike = { internal: true, bounds: { width: 1512 } };

    const host = new FocusDisplayHost({
      main: {
        isDestroyed: () => false,
        getBounds: () => ({ x: 0, y: 0, width: 1512, height: 982 }),
        webContents: { id: 7, isDestroyed: () => false, send },
        on: windowEmitter.on,
        removeListener: windowEmitter.removeListener,
      },
      screen: {
        getDisplayMatching: () => currentDisplay,
        getPrimaryDisplay: () => currentDisplay,
        on: screenEmitter.on,
        removeListener: screenEmitter.removeListener,
      },
      ipc: {
        on: ipcEmitter.on,
        removeListener: ipcEmitter.removeListener,
      },
    });

    const otherEvent = { sender: { id: 99 }, returnValue: undefined as unknown };
    ipcEmitter.emit(FOCUS_DISPLAY_CHANNELS.get, otherEvent);
    expect(otherEvent.returnValue).toBeUndefined();

    const mainEvent = { sender: { id: 7 }, returnValue: undefined as unknown };
    ipcEmitter.emit(FOCUS_DISPLAY_CHANNELS.get, mainEvent);
    expect(mainEvent.returnValue).toEqual({ isLaptopDisplay: true, displayWidth: 1512 });

    // Unchanged display produces no redundant IPC traffic.
    windowEmitter.emit("move");
    expect(send).not.toHaveBeenCalled();

    // Moving the window onto an external monitor notifies the renderer immediately.
    currentDisplay = { internal: false, bounds: { width: 3440 } };
    windowEmitter.emit("move");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(FOCUS_DISPLAY_CHANNELS.change, {
      isLaptopDisplay: false,
      displayWidth: 3440,
    });

    // Unplugging the external monitor (display-removed) flips back to the built-in laptop panel.
    currentDisplay = { internal: true, bounds: { width: 1728 } };
    screenEmitter.emit("display-removed");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(FOCUS_DISPLAY_CHANNELS.change, {
      isLaptopDisplay: true,
      displayWidth: 1728,
    });

    // Closing the window disposes every window, screen, and IPC listener.
    windowEmitter.emit("closed");
    expect(ipcEmitter.listenerCount(FOCUS_DISPLAY_CHANNELS.get)).toBe(0);
    expect(windowEmitter.listenerCount("move")).toBe(0);
    expect(screenEmitter.listenerCount("display-removed")).toBe(0);
    host.dispose();
  });
});
