import { useEffect } from "react";

import { isElectron } from "../../env";
import { isMacPlatform } from "../../lib/utils";
import { setWindowFullscreen, useFocusModeSessionStore } from "./focusModeSession";

export interface WindowFullscreenBridge {
  readonly getWindowFullscreenState?: () => boolean;
  readonly onWindowFullscreenStateChange?: (listener: (fullscreen: boolean) => void) => () => void;
}

/**
 * Whether the page itself holds element fullscreen, such as a playing video. The desktop shell
 * answers that by fullscreening the whole window (`syncHtmlFullscreen`), which is not the user
 * choosing desktop fullscreen. A preview `<webview>` stays inside the window and does not count,
 * the same exception the shell makes.
 */
export function isHtmlFullscreenActive(doc: Pick<Document, "fullscreenElement">): boolean {
  const element = doc.fullscreenElement;
  return element !== null && element.tagName !== "WEBVIEW";
}

/**
 * Reports native window fullscreen to `onChange`, once per actual change. Window changes that
 * arrive while the page holds element fullscreen are ignored: they are the shell's own response to
 * a video going fullscreen, so they must not turn Focus Mode on or off.
 */
export function subscribeWindowFullscreen(input: {
  readonly bridge: WindowFullscreenBridge;
  readonly doc: Pick<Document, "fullscreenElement">;
  readonly onChange: (fullscreen: boolean) => void;
}): () => void {
  const { bridge, doc, onChange } = input;
  if (
    typeof bridge.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  let accepted: boolean | null = null;
  const accept = (fullscreen: boolean) => {
    if (accepted === fullscreen) return;
    accepted = fullscreen;
    onChange(fullscreen);
  };
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    if (isHtmlFullscreenActive(doc)) return;
    accept(fullscreen);
  });
  // The window may have changed between the first render and this subscription.
  accept(!isHtmlFullscreenActive(doc) && bridge.getWindowFullscreenState());
  return unsubscribe;
}

function macosDesktopBridge(): WindowFullscreenBridge | null {
  if (!isElectron || !isMacPlatform(navigator.platform)) return null;
  return window.desktopBridge ?? null;
}

/**
 * Feeds macOS desktop fullscreen into the Focus Mode session. Mounted once by the shell; other
 * platforms and browsers have no fullscreen signal and use the manual preference alone.
 */
export function useFullscreenFocusState(): { readonly windowFullscreen: boolean } {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop bridge's window fullscreen events and mirrors them into the Focus Mode session store until unmount
  useEffect(() => {
    const bridge = macosDesktopBridge();
    if (bridge === null) return;
    const stop = subscribeWindowFullscreen({
      bridge,
      doc: document,
      onChange: setWindowFullscreen,
    });
    return () => {
      stop();
      setWindowFullscreen(false);
    };
  }, []);
  return { windowFullscreen: useFocusModeSessionStore((state) => state.windowFullscreen) };
}
