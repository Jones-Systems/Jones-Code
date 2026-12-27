import { useAtomValue } from "@effect/atom-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { sidebarProfileSwitchAtom } from "./state";

const LABEL_MS = 750;
const LABEL_POSITION = "absolute inset-x-0 top-1/3";

export function ProfileSwitchMotion({
  name,
  color,
}: {
  readonly name: string;
  readonly color: string | null;
}) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const latest = useAtomValue(sidebarProfileSwitchAtom);
  const [shown, setShown] = useState(latest.sequence);
  const [sidebar, setSidebar] = useState<HTMLElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- render the temporary label in this sidebar's overlay
  useLayoutEffect(() => {
    setSidebar(markerRef.current?.closest<HTMLElement>('[data-slot="sidebar"]') ?? null);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire each switch label once
  useLayoutEffect(() => {
    if (latest.sequence === shown) return;
    const timer = setTimeout(() => setShown(latest.sequence), LABEL_MS);
    return () => clearTimeout(timer);
  }, [latest, shown]);

  const container = sidebar?.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
  return (
    <>
      <span ref={markerRef} hidden />
      {container
        ? createPortal(
            <div
              role="status"
              data-sidebar-profile-label
              className={`${LABEL_POSITION} pointer-events-none z-30 flex justify-center px-4`}
            >
              {latest.sequence === shown ? null : (
                <span
                  key={latest.sequence}
                  className="flex max-w-full items-center gap-2 rounded-full border bg-popover px-3.5 py-1.5 text-sm font-medium text-popover-foreground shadow-lg transition-[opacity,scale] duration-150 starting:scale-95 starting:opacity-0 motion-reduce:transition-none"
                >
                  {color ? (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: color }}
                    />
                  ) : null}
                  <span className="truncate">{name}</span>
                </span>
              )}
            </div>,
            container,
          )
        : null}
    </>
  );
}
