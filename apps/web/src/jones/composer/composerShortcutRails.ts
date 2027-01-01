import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { observeResize } from "~/lib/observeResize";

export function resolveComposerShortcutRailsVisibility(input: {
  eligible: boolean;
  formWidth: number;
  hostWidth: number;
  conversationHeight: number;
  accountWidth: number;
  accountHeight: number;
}): boolean {
  // Keep shortcuts available in compact windows whenever the account group has a layout box.
  return (
    input.eligible &&
    input.formWidth > 0 &&
    input.hostWidth > 0 &&
    input.conversationHeight > 0 &&
    input.accountWidth > 0 &&
    input.accountHeight > 0
  );
}

export function useComposerShortcutRails(input: {
  host: HTMLDivElement | null;
  workspace: HTMLDivElement | null;
  formRef: RefObject<HTMLFormElement | null>;
  bandRef: RefObject<HTMLDivElement | null>;
  accountGroupRef: RefObject<HTMLDivElement | null>;
  eligible: boolean;
  contentKey: unknown;
  onOverlayHeightChange?: ((height: number) => void) | undefined;
}) {
  const {
    host,
    workspace,
    formRef,
    bandRef,
    accountGroupRef,
    eligible,
    contentKey,
    onOverlayHeightChange,
  } = input;
  const [layout, setLayout] = useState({ visible: false, height: 0 });
  const measure = () => {
    const form = formRef.current;
    const band = bandRef.current;
    if (!host || !workspace || !form || !band) return;
    const accountBounds = accountGroupRef.current?.getBoundingClientRect();
    const accountHeight = accountBounds?.height ?? 0;
    const overlay = host.closest<HTMLElement>("[data-chat-composer-overlay]");
    if (!overlay) return;
    const hostStyle = getComputedStyle(host);
    const hostWidth =
      host.clientWidth -
      (Number.parseFloat(hostStyle.paddingInlineStart) || 0) -
      (Number.parseFloat(hostStyle.paddingInlineEnd) || 0);
    const visible = resolveComposerShortcutRailsVisibility({
      eligible,
      formWidth: form.clientWidth,
      hostWidth,
      conversationHeight: workspace.clientHeight,
      accountWidth: accountBounds?.width ?? 0,
      accountHeight,
    });
    const height = visible ? accountHeight : 0;
    overlay.style.setProperty("--composer-rails-height", `${height}px`);
    setLayout((previous) =>
      previous.visible === visible && previous.height === height ? previous : { visible, height },
    );
  };

  const measuredContent = useRef(contentKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remeasure composer rails after committed content changes alter their geometry.
  useLayoutEffect(() => {
    if (measuredContent.current !== contentKey) {
      measuredContent.current = contentKey;
      measure();
    }
  }, [contentKey, measure]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own resize and font-loading subscriptions for composer rail geometry and release them on unmount.
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const elements = [
      host,
      workspace,
      formRef.current,
      bandRef.current,
      accountGroupRef.current,
      host?.closest<HTMLElement>("[data-chat-composer-overlay]"),
    ].filter((element): element is HTMLElement => element != null);
    const stopResize = observeResize(elements, measure);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      stopResize();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [host, workspace, formRef, bandRef, accountGroupRef, measure]);

  const visible = eligible && layout.visible;
  const height = eligible ? layout.height : 0;
  const publishedOverlayRef = useRef<{
    readonly host: HTMLDivElement;
    readonly height: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish overlay height synchronously after shortcut rail height changes commit so ChatView does not wait for an async ResizeObserver frame.
  useLayoutEffect(() => {
    if (!host || !onOverlayHeightChange) return;
    const previous = publishedOverlayRef.current;
    if (previous === null && height === 0) {
      publishedOverlayRef.current = { host, height: 0 };
      return;
    }
    if (previous !== null && previous.host === host && previous.height === height) return;
    publishedOverlayRef.current = { host, height };
    const overlay = host.closest<HTMLElement>("[data-chat-composer-overlay]");
    if (!overlay) return;
    onOverlayHeightChange(overlay.getBoundingClientRect().height);
  }, [host, height, onOverlayHeightChange]);

  return { visible, height };
}
