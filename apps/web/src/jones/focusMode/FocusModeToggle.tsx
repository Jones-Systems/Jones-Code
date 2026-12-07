import { FocusIcon } from "lucide-react";
import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Toggle } from "../../components/ui/toggle";
import { useFocusModeLayout } from "./FocusModeLayoutContext";
import { toggleFocusMode, useFocusModeWanted } from "./focusModeSession";
import { MIN_FOCUS_VIEWPORT_WIDTH } from "./resolveFocusLayout";

/**
 * The thread toolbar's Focus Mode control. Pressed means Focus Mode is wanted; when the window is
 * too narrow to hold it the control stays pressed and says why nothing changed.
 */
export function FocusModeToggle() {
  const gt = useGT();
  const wanted = useFocusModeWanted();
  const { isFocusModeActive } = useFocusModeLayout();
  const tooltip =
    wanted && !isFocusModeActive
      ? gt`Focus Mode needs a window at least ${{ width: MIN_FOCUS_VIEWPORT_WIDTH }}px wide`
      : gt`Toggle Focus Mode`;
  return (
    <SharedTooltipTrigger render={<span className="flex shrink-0" />} label={tooltip} side="bottom">
      <Toggle
        className="shrink-0 [-webkit-app-region:no-drag]"
        pressed={wanted}
        onPressedChange={() => {
          toggleFocusMode();
        }}
        aria-label={gt`Toggle Focus Mode`}
        data-focus-mode-toggle
        variant="ghost"
        size="sm"
      >
        <FocusIcon className="size-4" />
      </Toggle>
    </SharedTooltipTrigger>
  );
}
