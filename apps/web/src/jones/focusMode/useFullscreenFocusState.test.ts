import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_FOCUS_MODE_PREFERENCES } from "./focusModePreferences";
import {
  resolveFocusModeWanted,
  setWindowFullscreen,
  useFocusModeSessionStore,
} from "./focusModeSession";
import {
  isHtmlFullscreenActive,
  subscribeWindowFullscreen,
  type WindowFullscreenBridge,
} from "./useFullscreenFocusState";

function fakeBridge(initial: boolean) {
  let fullscreen = initial;
  const listeners = new Set<(fullscreen: boolean) => void>();
  const bridge: WindowFullscreenBridge = {
    getWindowFullscreenState: () => fullscreen,
    onWindowFullscreenStateChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    bridge,
    listenerCount: () => listeners.size,
    emit(next: boolean) {
      fullscreen = next;
      for (const listener of listeners) listener(next);
    },
  };
}

function fakeDocument() {
  const doc = { fullscreenElement: null as { tagName: string } | null };
  return {
    doc: doc as unknown as Pick<Document, "fullscreenElement">,
    enterHtmlFullscreen: (tag = "VIDEO") => {
      doc.fullscreenElement = { tagName: tag };
    },
    exitHtmlFullscreen: () => {
      doc.fullscreenElement = null;
    },
  };
}

function wantedNow(manualFocusModeEnabled = false) {
  const { windowFullscreen, fullscreenOverride } = useFocusModeSessionStore.getState();
  return resolveFocusModeWanted({
    preferences: { ...DEFAULT_FOCUS_MODE_PREFERENCES, manualFocusModeEnabled },
    windowFullscreen,
    fullscreenOverride,
  });
}

describe("subscribeWindowFullscreen", () => {
  beforeEach(() => {
    useFocusModeSessionStore.setState({ windowFullscreen: false, fullscreenOverride: null });
  });

  it("reports the window's fullscreen state at subscription and on every change, once each", () => {
    const { bridge, emit } = fakeBridge(true);
    const { doc } = fakeDocument();
    const onChange = vi.fn();
    subscribeWindowFullscreen({ bridge, doc, onChange });
    expect(onChange.mock.calls).toEqual([[true]]);
    emit(true);
    emit(false);
    emit(false);
    emit(true);
    expect(onChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("stops listening when unsubscribed", () => {
    const { bridge, listenerCount } = fakeBridge(false);
    const stop = subscribeWindowFullscreen({
      bridge,
      doc: fakeDocument().doc,
      onChange: vi.fn(),
    });
    expect(listenerCount()).toBe(1);
    stop();
    expect(listenerCount()).toBe(0);
  });

  it("does nothing without the desktop bridge methods", () => {
    const onChange = vi.fn();
    const stop = subscribeWindowFullscreen({ bridge: {}, doc: fakeDocument().doc, onChange });
    stop();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ignores the window fullscreening itself for an HTML video, in and out", () => {
    const { bridge, emit } = fakeBridge(false);
    const html = fakeDocument();
    const onChange = vi.fn();
    subscribeWindowFullscreen({ bridge, doc: html.doc, onChange });
    onChange.mockClear();

    html.enterHtmlFullscreen("VIDEO");
    emit(true); // the shell's response to the video going fullscreen
    expect(onChange).not.toHaveBeenCalled();

    html.exitHtmlFullscreen();
    emit(false);
    // The window was never in desktop fullscreen as far as Focus Mode is concerned.
    expect(onChange).not.toHaveBeenCalled();
  });

  it("does not read a window already fullscreen for a video at subscription as desktop fullscreen", () => {
    const { bridge } = fakeBridge(true);
    const html = fakeDocument();
    html.enterHtmlFullscreen("VIDEO");
    const onChange = vi.fn();
    subscribeWindowFullscreen({ bridge, doc: html.doc, onChange });
    expect(onChange.mock.calls).toEqual([[false]]);
  });

  it("still follows desktop fullscreen once element fullscreen has ended", () => {
    const { bridge, emit } = fakeBridge(false);
    const html = fakeDocument();
    const onChange = vi.fn();
    subscribeWindowFullscreen({ bridge, doc: html.doc, onChange });
    html.enterHtmlFullscreen();
    emit(true);
    html.exitHtmlFullscreen();
    emit(true);
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it("counts a preview <webview> as ordinary: the shell keeps it inside the window", () => {
    const html = fakeDocument();
    html.enterHtmlFullscreen("WEBVIEW");
    expect(isHtmlFullscreenActive(html.doc)).toBe(false);
    html.enterHtmlFullscreen("DIV");
    expect(isHtmlFullscreenActive(html.doc)).toBe(true);
    html.exitHtmlFullscreen();
    expect(isHtmlFullscreenActive(html.doc)).toBe(false);
  });

  it("activates Focus Mode when macOS fullscreen is entered, and releases it when it ends", () => {
    const { bridge, emit } = fakeBridge(false);
    subscribeWindowFullscreen({
      bridge,
      doc: fakeDocument().doc,
      onChange: setWindowFullscreen,
    });
    expect(wantedNow()).toBe(false);
    emit(true);
    expect(wantedNow()).toBe(true);
    emit(false);
    expect(wantedNow()).toBe(false);
  });

  it("does not activate Focus Mode while a video fullscreens the window", () => {
    const { bridge, emit } = fakeBridge(false);
    const html = fakeDocument();
    subscribeWindowFullscreen({ bridge, doc: html.doc, onChange: setWindowFullscreen });
    html.enterHtmlFullscreen();
    emit(true);
    expect(wantedNow()).toBe(false);
    html.exitHtmlFullscreen();
    emit(false);
    expect(wantedNow()).toBe(false);
  });

  it("does not turn Focus Mode off when a video plays inside desktop fullscreen", () => {
    const { bridge, emit } = fakeBridge(true);
    const html = fakeDocument();
    subscribeWindowFullscreen({ bridge, doc: html.doc, onChange: setWindowFullscreen });
    expect(wantedNow()).toBe(true);
    html.enterHtmlFullscreen();
    emit(true); // already fullscreen: the shell queues nothing, but a stray event must not matter
    emit(false); // a spurious leave while the video holds fullscreen
    expect(wantedNow()).toBe(true);
  });
});
