import { T, useGT } from "gt-react";
import { SettingResetButton } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { SettingsItemRow, SettingsSegmented, SettingsSlider } from "../settings/settingsKit";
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

type AppearancePatch = Partial<{
  [Key in keyof ThreadBoardAppearance]: ThreadBoardAppearance[Key] | undefined;
}>;

const CLEAR_STATUS_PILL_MEASUREMENTS = {
  statusPillHeight: undefined,
  statusPillFontSize: undefined,
  statusPillDotSize: undefined,
  statusPillDotGap: undefined,
  statusPillItemPadding: undefined,
  statusPillItemGap: undefined,
  statusPillBgOpacity: undefined,
} satisfies AppearancePatch;

/** Clears every status pill setting, measurements and pinned style alike. */
export const RESET_STATUS_PILL_APPEARANCE = {
  ...CLEAR_STATUS_PILL_MEASUREMENTS,
  statusPillPinnedStyle: undefined,
} satisfies AppearancePatch;

/** How many status pill settings differ from the defaults. */
export function countCustomStatusPillSettings(appearance: ThreadBoardAppearance): number {
  return (
    STATUS_PILL_MEASUREMENT_KEYS.filter((key) => appearance[key] !== undefined).length +
    (appearance.statusPillPinnedStyle !== undefined ? 1 : 0)
  );
}

/**
 * Status filter pill size and style. The `settings` variant renders divided rows for a
 * settings disclosure, whose header owns the group reset (`RESET_STATUS_PILL_APPEARANCE`);
 * the `compact` variant is the sidebar appearance panel's stacked layout with its own reset.
 */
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
  onPatch: (updates: AppearancePatch) => void;
  variant?: "settings" | "compact";
  idPrefix?: string;
}) {
  const gt = useGT();
  const resolved = resolveStatusPillAppearance(appearance);
  const activePreset = matchingStatusPillPreset(appearance);

  const measurementMeta: ReadonlyArray<readonly [StatusPillMeasurementKey, string, number]> = [
    ["statusPillHeight", gt`Pill height`, resolved.height],
    ["statusPillFontSize", gt`Number font size`, resolved.fontSize],
    ["statusPillDotSize", gt`Dot diameter`, resolved.dotSize],
    ["statusPillDotGap", gt`Dot ↔ number gap`, resolved.dotGap],
    ["statusPillItemPadding", gt`Item padding`, resolved.itemPadding],
    ["statusPillItemGap", gt`Gap between items`, resolved.itemGap],
    ["statusPillBgOpacity", gt`Frosted pill opacity`, resolved.bgOpacity],
  ];

  const hasCustomPillSettings = countCustomStatusPillSettings(appearance) > 0;

  const applyPreset = (presetKey: StatusPillPresetKey) => {
    if (presetKey === "sm") {
      onPatch(CLEAR_STATUS_PILL_MEASUREMENTS);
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

  const pinnedOptions: ReadonlyArray<readonly [StatusPillPinnedStyle, string]> = [
    ["badge", gt`Pinned badge (P1)`],
    ["counts", gt`Pin + live counts (P2)`],
  ];

  if (variant === "settings") {
    return (
      <>
        <SettingsItemRow
          inset
          title={<T>Size presets</T>}
          description={<T>Sets every pill measurement below at once.</T>}
          control={
            <ToggleGroup
              aria-label={gt`Status pill size presets`}
              value={activePreset ? [activePreset] : []}
              className="max-w-full flex-wrap"
              onValueChange={(values) => {
                const next = PRESET_KEYS.find((presetKey) => presetKey === values[0]);
                if (next !== undefined) applyPreset(next);
              }}
            >
              {PRESET_KEYS.map((presetKey) => (
                <Toggle key={presetKey} value={presetKey}>
                  {presetLabels[presetKey]}
                </Toggle>
              ))}
            </ToggleGroup>
          }
        />
        <SettingsItemRow
          inset
          title={
            <>
              <T>Pinned filter style</T>
              {appearance.statusPillPinnedStyle !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt`Reset pinned filter style`}
                  onClick={() => onSet("statusPillPinnedStyle", undefined)}
                />
              ) : null}
            </>
          }
          control={
            <SettingsSegmented
              label={gt`Pinned filter style`}
              value={resolved.pinnedStyle}
              options={pinnedOptions}
              onChange={(styleValue) =>
                onSet("statusPillPinnedStyle", styleValue === "badge" ? undefined : styleValue)
              }
            />
          }
        />
        {measurementMeta.map(([key, label, shown]) => {
          const spec = THREAD_BOARD_MEASUREMENTS[key];
          return (
            <SettingsItemRow
              key={key}
              inset
              title={
                <>
                  <label htmlFor={`${idPrefix}-${key}`}>{label}</label>
                  {appearance[key] !== undefined ? (
                    <SettingResetButton
                      ariaLabel={gt`Reset ${{ label: label.toLowerCase() }}`}
                      onClick={() => onSet(key, undefined)}
                    />
                  ) : null}
                </>
              }
              control={
                <SettingsSlider
                  id={`${idPrefix}-${key}`}
                  label={label}
                  value={shown}
                  min={spec.min}
                  max={spec.max}
                  step={getThreadBoardMeasurementStep(key)}
                  display={formatValue(shown, spec.unit)}
                  valueText={formatValue(shown, spec.unit)}
                  onChange={(value) => onSet(key, value)}
                />
              }
            />
          );
        })}
      </>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2.5">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              <T>Size presets</T>
            </p>
            {hasCustomPillSettings ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset status filter pills`}
                onClick={() => onPatch(RESET_STATUS_PILL_APPEARANCE)}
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
            <p className="text-xs text-muted-foreground">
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

      <div className="space-y-2.5">
        {measurementMeta.map(([key, label, shown]) => {
          const spec = THREAD_BOARD_MEASUREMENTS[key];
          const step = getThreadBoardMeasurementStep(key);
          const id = `${idPrefix}-${key}`;
          const customValue = appearance[key];
          return (
            <div key={key} className="min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={id} className="text-xs text-muted-foreground">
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
