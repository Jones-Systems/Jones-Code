import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { T, useGT } from "gt-react";
import type { Duration } from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { REVIEW_DURATIONS } from "./ReviewControls";

export interface RequestContextMenuProps {
  x: number;
  y: number;
  count: number;
  canApprove: boolean;
  canGrant: boolean;
  canDeny: boolean;
  onApprove: (duration: Duration | "once") => void;
  onDeny: () => void;
  onClose: () => void;
}

const DEFAULT_APPROVE_DURATION: Duration = 86400;

export function RequestContextMenu({
  x,
  y,
  count,
  canApprove,
  canGrant,
  canDeny,
  onApprove,
  onDeny,
  onClose,
}: RequestContextMenuProps) {
  const gt = useGT();
  const menuRef = useRef<HTMLDivElement>(null);
  const approveRowRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [position, setPosition] = useState({ left: x, top: y });
  const [submenuSide, setSubmenuSide] = useState<"right" | "left">("right");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the rendered floating menu against the viewport to clamp its screen coordinates.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPosition({ left, top });
    const estimatedSubmenuWidth = 176;
    setSubmenuSide(
      left + rect.width + estimatedSubmenuWidth + pad > window.innerWidth ? "left" : "right",
    );
  }, [x, y]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Dismiss the floating context menu on outside pointer interaction, Escape, scroll, or window blur.
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        (menuRef.current && target && menuRef.current.contains(target)) ||
        (submenuRef.current && target && submenuRef.current.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    const handleDismiss = () => onClose();
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [onClose]);

  const approveLabel = count > 1 ? gt("Approve all ({count})", { count }) : gt("Approve");
  const denyLabel = count > 1 ? gt("Deny all ({count})", { count }) : gt("Deny");

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={gt("Request actions")}
      style={{ left: position.left, top: position.top }}
      className="fixed z-50 min-w-44 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg/10 select-none"
      onContextMenu={(event) => event.preventDefault()}
    >
      {count > 1 ? (
        <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
          {gt("{count} requests selected", { count })}
        </div>
      ) : null}
      <div
        ref={approveRowRef}
        className="relative flex items-center rounded-sm hover:bg-accent hover:text-accent-foreground"
        onMouseEnter={() => {
          if (canApprove) setSubmenuOpen(true);
        }}
        onMouseLeave={() => setSubmenuOpen(false)}
      >
        <button
          type="button"
          role="menuitem"
          disabled={!canApprove}
          className="flex min-w-0 flex-1 items-center rounded-l-sm px-2 py-1.5 text-left text-xs disabled:pointer-events-none disabled:opacity-50"
          onClick={() => {
            if (!canApprove) return;
            onApprove(canGrant ? DEFAULT_APPROVE_DURATION : "once");
            onClose();
          }}
        >
          {approveLabel}
        </button>
        <button
          type="button"
          aria-label={gt("Choose approval duration")}
          aria-haspopup="menu"
          aria-expanded={submenuOpen}
          disabled={!canApprove}
          className="grid size-7 shrink-0 place-items-center rounded-r-sm text-xs text-muted-foreground hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
          onClick={(event) => {
            event.stopPropagation();
            if (canApprove) setSubmenuOpen((open) => !open);
          }}
        >
          ▸
        </button>
        {submenuOpen && canApprove ? (
          <div
            ref={submenuRef}
            role="menu"
            aria-label={gt("Approval duration")}
            className={`absolute top-0 z-50 min-w-40 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg/10 ${
              submenuSide === "right" ? "left-full ml-1" : "right-full mr-1"
            }`}
          >
            {REVIEW_DURATIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="menuitem"
                disabled={!canGrant}
                className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
                onClick={() => {
                  if (!canGrant) return;
                  onApprove(option.durationSeconds);
                  onClose();
                }}
              >
                {option.label}
              </button>
            ))}
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                onApprove("once");
                onClose();
              }}
            >
              <T>This request only</T>
            </button>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        role="menuitem"
        disabled={!canDeny}
        className="flex w-full items-center rounded-sm px-2 py-1.5 text-left text-xs text-destructive hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
        onMouseEnter={() => setSubmenuOpen(false)}
        onClick={() => {
          if (!canDeny) return;
          onDeny();
          onClose();
        }}
      >
        {denyLabel}
      </button>
    </div>,
    document.body,
  );
}
