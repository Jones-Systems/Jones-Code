import { useGT } from "gt-react";
import { useId } from "react";
import { SettingsSlider } from "../settings/settingsKit";
import { THREAD_TITLE_BRIGHTNESS_BOOST } from "./model";

function brightnessValueText(value: number) {
  return value === 0
    ? "Current colours"
    : value === 100
      ? "Highest contrast"
      : `${value}% toward highest contrast`;
}

/**
 * Sidebar thread title brightness. `settings` is a settings row control in the Appearance
 * slider style; `compact` is the stacked slider in the sidebar appearance panel.
 */
export function ThreadTitleBrightnessSlider({
  value,
  onChange,
  variant = "compact",
}: {
  value: number;
  onChange: (value: number) => void;
  variant?: "settings" | "compact";
}) {
  const gt = useGT();
  const id = useId();
  if (variant === "settings") {
    return (
      <SettingsSlider
        id={id}
        label={gt`Sidebar thread title brightness`}
        value={value}
        min={THREAD_TITLE_BRIGHTNESS_BOOST.min}
        max={THREAD_TITLE_BRIGHTNESS_BOOST.max}
        step={5}
        display={`${value}%`}
        valueText={brightnessValueText(value)}
        onChange={onChange}
      />
    );
  }
  return (
    <div className="w-full min-w-0">
      <label htmlFor={id} className="flex justify-between gap-2 text-xs">
        <span>Title brightness</span>
        <output>{value}%</output>
      </label>
      <input
        id={id}
        className="w-full cursor-pointer"
        type="range"
        min={THREAD_TITLE_BRIGHTNESS_BOOST.min}
        max={THREAD_TITLE_BRIGHTNESS_BOOST.max}
        step={5}
        aria-label={gt`Sidebar thread title brightness`}
        value={value}
        aria-valuetext={brightnessValueText(value)}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>Current</span>
        <span>Higher contrast</span>
      </div>
    </div>
  );
}
