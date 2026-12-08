import { useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";

import { ThreadHoverCardPopup } from "../../components/ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "../../components/ui/tooltip";

/** Horizontal lead-in so the hover card's left edge sits flush with the hovered icon/cursor. */
const HOVER_CARD_CURSOR_LEAD_PX = 20;

function readHoverClientX(event: Event | undefined): number | null {
  if (event === undefined || !("clientX" in event) || !("clientY" in event)) return null;
  const { clientX, clientY } = event as MouseEvent;
  return clientX !== 0 || clientY !== 0 ? clientX : null;
}

/**
 * Keys Base UI's Tooltip when the trigger tag swaps (`div` <-> `button`) so hover listeners
 * re-bind, and anchors the card above the hovered point instead of centered over wide rows.
 */
export function SubagentHoverTooltip(props: {
  readonly trigger: ReactElement;
  readonly triggerKey?: string | undefined;
  readonly delay?: number | undefined;
  readonly anchor?: ComponentProps<typeof ThreadHoverCardPopup>["anchor"];
  readonly side?: ComponentProps<typeof ThreadHoverCardPopup>["side"];
  readonly align?: ComponentProps<typeof ThreadHoverCardPopup>["align"];
  readonly sideOffset?: ComponentProps<typeof ThreadHoverCardPopup>["sideOffset"];
  readonly children: ReactNode;
}) {
  const triggerElRef = useRef<HTMLElement | null>(null);
  const pointerOffsetXRef = useRef<number | null>(null);
  const isOpenRef = useRef(false);
  const [anchorOffsetX, setAnchorOffsetX] = useState<number | null>(null);

  const virtualAnchor = {
    getBoundingClientRect(): DOMRect {
      const trigger = triggerElRef.current;
      if (!trigger) return new DOMRect(0, 0, 0, 0);
      const rect = trigger.getBoundingClientRect();
      if (anchorOffsetX === null) return rect;
      const x = Math.min(
        Math.max(rect.left + anchorOffsetX - HOVER_CARD_CURSOR_LEAD_PX, rect.left),
        rect.right,
      );
      return new DOMRect(x, rect.top, 0, rect.height);
    },
    get contextElement() {
      return triggerElRef.current ?? undefined;
    },
  };

  const recordPointer = (element: HTMLElement, clientX: number, clientY: number) => {
    triggerElRef.current = element;
    if (!isOpenRef.current && (clientX !== 0 || clientY !== 0)) {
      const rect = element.getBoundingClientRect();
      pointerOffsetXRef.current = clientX - rect.left;
    }
  };

  const derivedKey =
    props.triggerKey ?? (typeof props.trigger.type === "string" ? props.trigger.type : undefined);

  return (
    <Tooltip
      key={derivedKey}
      onOpenChange={(open, details) => {
        isOpenRef.current = open;
        if (!open) {
          pointerOffsetXRef.current = null;
          return;
        }
        if (details.reason === "trigger-focus") {
          pointerOffsetXRef.current = null;
          setAnchorOffsetX(null);
          return;
        }
        const trigger = triggerElRef.current;
        const clientX = readHoverClientX(details.event);
        const nextOffset =
          trigger !== null && clientX !== null
            ? clientX - trigger.getBoundingClientRect().left
            : pointerOffsetXRef.current;
        pointerOffsetXRef.current = nextOffset;
        setAnchorOffsetX(nextOffset);
      }}
    >
      <TooltipTrigger
        ref={(element) => {
          triggerElRef.current = element;
        }}
        delay={props.delay ?? 200}
        render={props.trigger}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") {
            recordPointer(event.currentTarget, event.clientX, event.clientY);
          }
        }}
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") {
            recordPointer(event.currentTarget, event.clientX, event.clientY);
          }
        }}
        onMouseMove={(event) => {
          recordPointer(event.currentTarget, event.clientX, event.clientY);
        }}
        onMouseLeave={() => {
          if (!isOpenRef.current) {
            pointerOffsetXRef.current = null;
          }
        }}
      />
      <ThreadHoverCardPopup
        anchor={props.anchor ?? virtualAnchor}
        side={props.side ?? "top"}
        align={props.align ?? "start"}
        sideOffset={props.sideOffset ?? 6}
        instantPosition
      >
        {props.children}
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
