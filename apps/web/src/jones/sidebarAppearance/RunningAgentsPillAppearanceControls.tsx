import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { Button } from "../../components/ui/button";
import { TooltipProvider } from "../../components/ui/tooltip";
import { summarizeRunningAgents } from "../runningAgents/model";
import { RunningAgentsPill } from "../runningAgents/RunningAgentsPill";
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

export function RunningAgentsPillAppearanceControls({
  appearance,
  onSet,
  onPatch,
  variant = "settings",
  idPrefix = "running-agents-pill",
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
  const previewSummary = makePreviewSummary(gt`Mac mini`, gt`VPS`);
  const resolved = resolveRunningAgentsPillAppearance(appearance);
  const compact = variant === "compact";

  const hasCustomSettings =
    appearance.runningAgentsDefaultStyle !== undefined ||
    appearance.runningAgentsDarkBacking !== undefined ||
    appearance.runningAgentsRecordingStyle !== undefined;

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

  const resetSettings = () => {
    onPatch({
      runningAgentsDefaultStyle: undefined,
      runningAgentsDarkBacking: undefined,
      runningAgentsRecordingStyle: undefined,
    });
  };

  const backingInputId = `${idPrefix}-dark-backing`;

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
                onClick={() =>
                  onSet(
                    "runningAgentsDefaultStyle",
                    styleValue === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.defaultStyle
                      ? undefined
                      : styleValue,
                  )
                }
              >
                {optionLabel}
              </Button>
            ))}
          </div>
        </div>

        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className={compact ? "text-xs text-muted-foreground" : "text-sm font-medium"}>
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
                onClick={() =>
                  onSet(
                    "runningAgentsRecordingStyle",
                    styleValue === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.recordingStyle
                      ? undefined
                      : styleValue,
                  )
                }
              >
                {optionLabel}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div className="min-w-0 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={backingInputId}
            className={compact ? "text-xs text-muted-foreground" : "text-sm font-medium"}
          >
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
          onChange={(event) => {
            const next = Number.parseInt(event.target.value, 10);
            if (!Number.isInteger(next)) return;
            onSet(
              "runningAgentsDarkBacking",
              next === DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.darkBacking ? undefined : next,
            );
          }}
          className="w-full accent-primary"
        />
      </div>

      <TooltipProvider>
        <div
          data-running-agents-appearance-preview=""
          aria-label={gt`Agents pill and Jarvis status preview`}
          role="group"
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-3 rounded-lg border border-border/70 bg-sidebar p-3"
        >
          <div className="flex flex-col items-center gap-1.5">
            <span className="text-xs text-sidebar-muted-foreground">
              <T>Off</T>
            </span>
            <RunningAgentsPill summary={previewSummary} jarvisStatus={null} appearance={resolved} />
          </div>
          <div className="flex flex-col items-center gap-1.5">
            <span className="text-xs text-sidebar-muted-foreground">
              <T>Ready</T>
            </span>
            <RunningAgentsPill
              summary={previewSummary}
              jarvisStatus={{ availability: "connected", captureState: "ready" }}
              appearance={resolved}
            />
          </div>
          <div className="flex flex-col items-center gap-1.5">
            <span className="text-xs text-sidebar-muted-foreground">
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
    </div>
  );
}
