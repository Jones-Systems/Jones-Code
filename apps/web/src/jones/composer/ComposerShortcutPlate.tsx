import type { ReactNode, Ref } from "react";

export function ComposerShortcutRails({
  bandRef,
  visible,
  height,
  children,
}: {
  bandRef: Ref<HTMLDivElement>;
  visible: boolean;
  height: number;
  children: ReactNode;
}) {
  return (
    <div
      ref={bandRef}
      data-chat-composer-shortcut-rails="true"
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
      className="relative w-full"
      style={{ height }}
    >
      <div
        className="pointer-events-auto relative isolate w-fit max-w-full"
        style={{ visibility: visible ? "visible" : "hidden" }}
      >
        <div
          aria-hidden
          data-composer-shortcut-plate="true"
          className="pointer-events-none absolute inset-0 -z-10 bg-background"
        />
        {children}
      </div>
    </div>
  );
}
