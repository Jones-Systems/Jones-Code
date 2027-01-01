import { SELECTION_METHOD } from "./protocol.ts";
import { forwardShortcuts, onShortcutConfig } from "./shortcuts.js";

if (window.parent !== window || window.ReactNativeWebView) {
  let pending = false;
  let shown = false;
  let textLength = 0;
  let revision = 0;
  if (window.parent !== window) {
    let config;
    onShortcutConfig(({ pendingSelection }) => {
      config =
        Array.isArray(pendingSelection?.shortcuts) && Array.isArray(pendingSelection.blocked)
          ? pendingSelection
          : undefined;
    });
    // The reader can press the shortcut before the parent responds to this selection.
    // Once the parent has processed the revision, it owns availability again.
    forwardShortcuts(() =>
      config && revision > config.revision && textLength > 0 && textLength <= config.maxTextLength
        ? config
        : undefined,
    );
  }
  function report() {
    pending = false;
    const selection = document.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const text =
      range &&
      !document.activeElement?.matches("input,textarea") &&
      !document.activeElement?.isContentEditable
        ? selection.toString().trim().slice(0, 8001)
        : "";
    const rect = text ? range.getBoundingClientRect() : null;
    send(text, rect);
  }
  function send(text, rect, scrolled = false) {
    // The host keeps its menu open on other empty reports while the menu has the focus.
    shown = !!text || (shown && !scrolled);
    textLength = text.length;
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params: {
        text,
        left: rect?.left ?? 0,
        right: rect?.right ?? 0,
        top: rect?.top ?? 0,
        bottom: rect?.bottom ?? 0,
        scrolled,
      },
    };
    if (window.parent !== window) {
      window.parent.postMessage(
        { ...message, params: { ...message.params, revision: ++revision } },
        "*",
      );
    }
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function dismiss(scrolled) {
    if (shown) send("", null, scrolled);
  }
  // Neither leaving the frame nor scrolling a nested panel changes the selected range.
  window.addEventListener("blur", () => dismiss(false));
  document.addEventListener("scroll", () => dismiss(true), true);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !event.isComposing) dismiss(false);
    },
    true,
  );
  document.addEventListener("selectionchange", () => {
    if (!pending) requestAnimationFrame(report);
    pending = true;
  });
}
