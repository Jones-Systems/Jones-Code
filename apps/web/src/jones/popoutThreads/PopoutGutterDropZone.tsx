import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { PopoutSlotName } from "./popoutSlots";
import { usePopoutDropHandler, useThreadDropSurface } from "./useThreadPaneDrop";

/** Scopes the gutter's drop listener only: an empty gutter belongs to no environment. */
const GUTTER_DROP_SCOPE = EnvironmentId.make("jones-popout-gutter");

/**
 * What an empty Focus Mode gutter holds: the place to drop a thread dragged from a sidebar to pop
 * it out here. It is black like the gutter until a thread drag is under way, then outlined, and
 * labelled once the pointer is over it. The shell mounts it only while the gutter is visible, so a
 * gutter the right panel covers takes no drop.
 */
export function PopoutGutterDropZone({ slot }: { readonly slot: PopoutSlotName }) {
  const gt = useGT();
  const onDrop = usePopoutDropHandler(slot);
  const { attach, props } = useThreadDropSurface<HTMLDivElement>({
    environmentId: GUTTER_DROP_SCOPE,
    targetKey: slot,
    enabled: true,
    kind: "gutter",
    label: slot === "left" ? gt`Drop to open in Left Gutter` : gt`Drop to open in Right Gutter`,
    onDrop,
  });
  return (
    <div
      ref={attach}
      {...props}
      className="min-h-0 min-w-0 flex-1"
      data-jones-popout-gutter-drop={slot}
    />
  );
}
