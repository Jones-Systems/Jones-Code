import { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { SettingResetButton } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { TooltipProvider } from "../../components/ui/tooltip";
import { summarizeRunningAgents } from "../runningAgents/model";
import { RunningAgentsPill } from "../runningAgents/RunningAgentsPill";
import { SettingsItemRow, SettingsSegmented, SettingsSlider } from "../settings/settingsKit";
import {
  DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE,
  RUNNING_AGENTS_DARK_BACKING_MAX,
  RUNNING_AGENTS_DARK_BACKING_MIN,
  resolveRunningAgentsPillAppearance,
  type RunningAgentsDefaultStyle,
  type RunningAgentsRecordingStyle,
  type ThreadBoardAppearance,
} from "./threadBoardAppearance";

function makePreviewSummary(localLabel: string, vpsLabel: string) {
  return summarizeRunningAgents([
    {
      environmentId: EnvironmentId.make("preview-local"),
      label: localLabel,
      machineKind: "desktop",
      enabled: true,
      counts: { agents: 6, subagents: 4, needsInput: 0, queued: 0 },
    },
    {
      environmentId: EnvironmentId.make("preview-vps"),
      label: vpsLabel,
      machineKind: "server",
      enabled: true,
      counts: null,
    },
  ]);
}

type AppearancePatch = Partial<{
  [Key in keyof ThreadBoardAppearance]: ThreadBoardAppearance[Key] | undefined;
}>;

/** Clears the agents pill and Jarvis status settings. */
export const RESET_RUNNING_AGENTS_PILL_APPEARANCE = {
  runningAgentsDefaultStyle: undefined,
  runningAgentsDarkBacking: undefined,
  runningAgentsRecordingStyle: undefined,
} satisfies AppearancePatch;

/** How many agents pill and Jarvis status settings differ from the defaults. */
export function countCustomRunningAgentsPillSettings(appearance: ThreadBoardAppearance): number {
  return [
    appearance.runningAgentsDefaultStyle,
    appearance.runningAgentsDarkBacking,
    appearance.runningAgentsRecordingStyle,
  ].filter((value) => value !== undefined).length;
}

/**
 * Agents pill and Jarvis status styling. The `settings` variant renders divided rows for a
 * settings disclosure, with the group reset beside the preview unless `showReset` is off
 * because the disclosure header carries it; the `compact` variant is the sidebar appearance
 * panel's stacked layout.
 */
export function RunningAgentsPillAppearanceControls({
  appearance,
  onSet,
  onPatch,
  variant = "settings",
  idPrefix = "running-agents-pill",
  showReset = true,
}: {
  appearance: ThreadBoardAppearance;
  onSet: <Key extends keyof ThreadBoardAppearance>(
    key: Key,
    value: ThreadBoardAppearance[Key],
  ) => void;
  onPatch: (updates: AppearancePatch) => void;
  variant?: "settings" | "compact";
  idPrefix?: string;
  showReset?: boolean;
}) {
  const gt = useGT();
  const previewSummary = makePreviewSummary(gt`Mac mini`, gt`VPS`);
  const resolved = resolveRunningAgentsPillAppearance(appearance);

  const hasCustomSettings = countCustomRunningAgentsPillSettings(appearance) > 0;

  const defaultStyleOptions: ReadonlyArray<readonly [RunningAgentsDefaultStyle, string]> = [
    ["d3", gt`Blue pill + ring (D3)`],
    ["d1", gt`Brighter blue (D1)`],
    ["d2", gt`Sky blue (D2)`],
    ["d4", gt`Crisp white (D4)`],
  ];

  const recordingStyleOptions: ReadonlyArray<readonly [RunningAgentsRecordingStyle, string]> = [
    ["solid-red", gt`Solid red pill (C)`],
    ["mic-morph", gt`Mic + live dot (D)`],
  ];

  const resetSettings = () => onPatch(RESET_RUNNING_AGENTS_PILL_APPEARANCE);
  const setDefaultStyle = (styleValue: RunningAgentsDefaultStyle) =>
    onSet(
      "runningAgentsDefaultStyle",
      styleValue === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.defaultStyle ? undefined : styleValue,
    );
  const setRecordingStyle = (styleValue: RunningAgentsRecordingStyle) =>
    onSet(
      "runningAgentsRecordingStyle",
      styleValue === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.recordingStyle ? undefined : styleValue,
    );
  const setDarkBacking = (next: number) => {
    if (!Number.isInteger(next)) return;
    onSet(
      "runningAgentsDarkBacking",
      next === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.darkBacking ? undefined : next,
    );
  };

  const backingInputId = `${idPrefix}-dark-backing`;

  const preview = (
    <TooltipProvider>
      <div
        data-running-agents-appearance-preview=""
        aria-label={gt`Agents pill and Jarvis status preview`}
        role="group"
        className="dark flex flex-wrap items-center gap-3 rounded-lg border border-border/70 px-3 py-2"
        style={{
          background: "linear-gradient(125deg, #251345 0%, #3d1d66 52%, #4a2172 100%)",
        }}
      >
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-white/70">
            <T>Off</T>
          </span>
          <RunningAgentsPill summary={previewSummary} jarvisStatus={null} appearance={resolved} />
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-white/70">
            <T>Ready</T>
          </span>
          <RunningAgentsPill
            summary={previewSummary}
            jarvisStatus={{ availability: "connected", captureState: "ready" }}
            appearance={resolved}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-white/70">
            <T>Recording</T>
          </span>
          <RunningAgentsPill
            summary={previewSummary}
            jarvisStatus={{ availability: "connected", captureState: "recording" }}
            appearance={resolved}
          />
        </div>
      </div>
    </TooltipProvider>
  );

  if (variant === "settings") {
    return (
      <>
        <SettingsItemRow
          inset
          title={
            <>
              <T>Default style (Jarvis off)</T>
              {appearance.runningAgentsDefaultStyle !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt`Reset agents pill default style`}
                  onClick={() => onSet("runningAgentsDefaultStyle", undefined)}
                />
              ) : null}
            </>
          }
          control={
            <SettingsSegmented
              label={gt`Agents pill default style`}
              value={resolved.defaultStyle}
              options={defaultStyleOptions}
              onChange={setDefaultStyle}
            />
          }
        />
        <SettingsItemRow
          inset
          title={
            <>
              <T>Jarvis recording style</T>
              {appearance.runningAgentsRecordingStyle !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt`Reset Jarvis recording style`}
                  onClick={() => onSet("runningAgentsRecordingStyle", undefined)}
                />
              ) : null}
            </>
          }
          control={
            <SettingsSegmented
              label={gt`Jarvis recording style`}
              value={resolved.recordingStyle}
              options={recordingStyleOptions}
              onChange={setRecordingStyle}
            />
          }
        />
        <SettingsItemRow
          inset
          title={
            <>
              <label htmlFor={backingInputId}>
                <T>Default pill dark backing</T>
              </label>
              {appearance.runningAgentsDarkBacking !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default pill dark backing`}
                  onClick={() => onSet("runningAgentsDarkBacking", undefined)}
                />
              ) : null}
            </>
          }
          control={
            <SettingsSlider
              id={backingInputId}
              label={gt`Default pill dark backing`}
              value={resolved.darkBacking}
              min={RUNNING_AGENTS_DARK_BACKING_MIN}
              max={RUNNING_AGENTS_DARK_BACKING_MAX}
              display={`${resolved.darkBacking}%`}
              valueText={`${resolved.darkBacking}%`}
              onChange={setDarkBacking}
            />
          }
        />
        <SettingsItemRow
          inset
          title={<T>Preview</T>}
          control={
            showReset && hasCustomSettings ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset agents pill and Jarvis appearance`}
                onClick={resetSettings}
              >
                <T>Reset</T>
              </Button>
            ) : undefined
          }
        >
          <div className="pt-2">{preview}</div>
        </SettingsItemRow>
      </>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2.5">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              <T>Default style (Jarvis off)</T>
            </p>
            {hasCustomSettings ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset agents pill and Jarvis appearance`}
                onClick={resetSettings}
              >
                <T>Reset</T>
              </Button>
            ) : null}
          </div>
          <div
            role="group"
            aria-label={gt`Agents pill default style`}
            className="flex flex-wrap gap-1.5"
          >
            {defaultStyleOptions.map(([styleValue, optionLabel]) => (
              <Button
                key={styleValue}
                size="xs"
                variant={resolved.defaultStyle === styleValue ? "secondary" : "outline"}
                aria-pressed={resolved.defaultStyle === styleValue}
                onClick={() => setDefaultStyle(styleValue)}
              >
                {optionLabel}
              </Button>
            ))}
          </div>
        </div>

        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              <T>Jarvis recording style</T>
            </p>
            {appearance.runningAgentsRecordingStyle !== undefined ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset Jarvis recording style`}
                onClick={() => onSet("runningAgentsRecordingStyle", undefined)}
              >
                <T>Reset</T>
              </Button>
            ) : null}
          </div>
          <div
            role="group"
            aria-label={gt`Jarvis recording style`}
            className="flex flex-wrap gap-1.5"
          >
            {recordingStyleOptions.map(([styleValue, optionLabel]) => (
              <Button
                key={styleValue}
                size="xs"
                variant={resolved.recordingStyle === styleValue ? "secondary" : "outline"}
                aria-pressed={resolved.recordingStyle === styleValue}
                onClick={() => setRecordingStyle(styleValue)}
              >
                {optionLabel}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div className="min-w-0 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={backingInputId} className="text-xs text-muted-foreground">
            <T>Default pill dark backing</T>
          </label>
          <span className="text-xs text-muted-foreground tabular-nums">
            {resolved.darkBacking}%
          </span>
        </div>
        <input
          id={backingInputId}
          type="range"
          min={RUNNING_AGENTS_DARK_BACKING_MIN}
          max={RUNNING_AGENTS_DARK_BACKING_MAX}
          step={1}
          value={resolved.darkBacking}
          aria-label={gt`Default pill dark backing`}
          onChange={(event) => setDarkBacking(Number.parseInt(event.target.value, 10))}
          className="w-full accent-primary"
        />
      </div>

      {preview}
    </div>
  );
}
