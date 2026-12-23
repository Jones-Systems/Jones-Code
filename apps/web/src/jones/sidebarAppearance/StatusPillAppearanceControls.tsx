import { T, useGT } from "gt-react";
import { Button } from "../../components/ui/button";
import {
  STATUS_PILL_MEASUREMENT_KEYS,
  STATUS_PILL_PRESETS,
  THREAD_BOARD_MEASUREMENTS,
  getThreadBoardMeasurementStep,
  matchingStatusPillPreset,
  resolveStatusPillAppearance,
  type StatusPillMeasurementKey,
  type StatusPillPinnedStyle,
  type StatusPillPresetKey,
  type ThreadBoardAppearance,
} from "./threadBoardAppearance";

const PRESET_KEYS = Object.keys(STATUS_PILL_PRESETS) as StatusPillPresetKey[];

function formatValue(value: number, unit: string) {
  return `${value}${unit}`;
}

export function StatusPillAppearanceControls({
  appearance,
  onSet,
  onPatch,
  variant = "settings",
  idPrefix = "status-pill",
}: {
  appearance: ThreadBoardAppearance;
  onSet: <Key extends keyof ThreadBoardAppearance>(
    key: Key,
    value: ThreadBoardAppearance[Key],
  ) => void;
  onPatch: (
    updates: Partial<{
      [Key in keyof ThreadBoardAppearance]: ThreadBoardAppearance[Key] | undefined;
    }>,
  ) => void;
  variant?: "settings" | "compact";
  idPrefix?: string;
}) {
  const gt = useGT();
  const resolved = resolveStatusPillAppearance(appearance);
  const activePreset = matchingStatusPillPreset(appearance);
  const compact = variant === "compact";

  const measurementMeta: ReadonlyArray<readonly [StatusPillMeasurementKey, string, number]> = [
    ["statusPillHeight", gt`Pill height`, resolved.height],
    ["statusPillFontSize", gt`Number font size`, resolved.fontSize],
    ["statusPillDotSize", gt`Dot diameter`, resolved.dotSize],
    ["statusPillDotGap", gt`Dot ↔ number gap`, resolved.dotGap],
    ["statusPillItemPadding", gt`Item padding`, resolved.itemPadding],
    ["statusPillItemGap", gt`Gap between items`, resolved.itemGap],
    ["statusPillBgOpacity", gt`Frosted pill opacity`, resolved.bgOpacity],
  ];

  const hasCustomPillSettings =
    appearance.statusPillPinnedStyle !== undefined ||
    STATUS_PILL_MEASUREMENT_KEYS.some((key) => appearance[key] !== undefined);

  const applyPreset = (presetKey: StatusPillPresetKey) => {
    if (presetKey === "sm") {
      onPatch({
        statusPillHeight: undefined,
        statusPillFontSize: undefined,
        statusPillDotSize: undefined,
        statusPillDotGap: undefined,
        statusPillItemPadding: undefined,
        statusPillItemGap: undefined,
        statusPillBgOpacity: undefined,
      });
      return;
    }
    onPatch({ ...STATUS_PILL_PRESETS[presetKey] });
  };

  const presetLabels: Record<StatusPillPresetKey, string> = {
    xs: gt`XS · 18px`,
    sm: gt`S · 20px`,
    md: gt`M · 22px`,
    lg: gt`L · 24px`,
  };

  const resetPillSettings = () => {
    onPatch({
      statusPillHeight: undefined,
      statusPillFontSize: undefined,
      statusPillDotSize: undefined,
      statusPillDotGap: undefined,
      statusPillItemPadding: undefined,
      statusPillItemGap: undefined,
      statusPillBgOpacity: undefined,
      statusPillPinnedStyle: undefined,
    });
  };

  const pinnedOptions: ReadonlyArray<readonly [StatusPillPinnedStyle, string]> = [
    ["badge", gt`Pinned badge (P1)`],
    ["counts", gt`Pin + live counts (P2)`],
  ];

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div
        className={
          compact ? "space-y-2.5" : "grid gap-x-6 gap-y-4 @min-[28rem]/controls:grid-cols-2"
        }
      >
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className={compact ? "text-xs text-muted-foreground" : "text-sm font-medium"}>
              <T>Size presets</T>
            </p>
            {hasCustomPillSettings ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset status filter pills`}
                onClick={resetPillSettings}
              >
                <T>Reset</T>
              </Button>
            ) : null}
          </div>
          <div
            role="group"
            aria-label={gt`Status pill size presets`}
            className="flex flex-wrap gap-1.5"
          >
            {PRESET_KEYS.map((presetKey) => (
              <Button
                key={presetKey}
                size="xs"
                variant={activePreset === presetKey ? "secondary" : "outline"}
                aria-pressed={activePreset === presetKey}
                onClick={() => applyPreset(presetKey)}
              >
                {presetLabels[presetKey]}
              </Button>
            ))}
          </div>
        </div>

        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className={compact ? "text-xs text-muted-foreground" : "text-sm font-medium"}>
              <T>Pinned filter style</T>
            </p>
            {appearance.statusPillPinnedStyle !== undefined ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset pinned filter style`}
                onClick={() => onSet("statusPillPinnedStyle", undefined)}
              >
                <T>Reset</T>
              </Button>
            ) : null}
          </div>
          <div role="group" aria-label={gt`Pinned filter style`} className="flex flex-wrap gap-1.5">
            {pinnedOptions.map(([styleValue, optionLabel]) => (
              <Button
                key={styleValue}
                size="xs"
                variant={resolved.pinnedStyle === styleValue ? "secondary" : "outline"}
                aria-pressed={resolved.pinnedStyle === styleValue}
                onClick={() =>
                  onSet("statusPillPinnedStyle", styleValue === "badge" ? undefined : styleValue)
                }
              >
                {optionLabel}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div
        className={
          compact ? "space-y-2.5" : "grid gap-x-6 gap-y-4 @min-[28rem]/controls:grid-cols-2"
        }
      >
        {measurementMeta.map(([key, label, shown]) => {
          const spec = THREAD_BOARD_MEASUREMENTS[key];
          const step = getThreadBoardMeasurementStep(key);
          const id = `${idPrefix}-${key}`;
          const customValue = appearance[key];
          return (
            <div key={key} className="min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={id}
                  className={compact ? "text-xs text-muted-foreground" : "text-sm font-medium"}
                >
                  {label}
                </label>
                <div className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="min-w-11 text-right text-xs text-muted-foreground tabular-nums"
                  >
                    {formatValue(shown, spec.unit)}
                  </span>
                  {customValue !== undefined ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Reset ${{ label: label.toLowerCase() }}`}
                      onClick={() => onSet(key, undefined)}
                    >
                      <T>Reset</T>
                    </Button>
                  ) : null}
                </div>
              </div>
              <input
                id={id}
                type="range"
                className="w-full min-w-0 cursor-pointer accent-primary"
                value={shown}
                min={spec.min}
                max={spec.max}
                step={step}
                aria-valuetext={formatValue(shown, spec.unit)}
                onChange={(event) => onSet(key, event.currentTarget.valueAsNumber)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
