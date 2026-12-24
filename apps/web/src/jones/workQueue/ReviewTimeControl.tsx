import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceReviewHoldSettings } from "@t3tools/contracts/voiceReview";
import { useGT } from "gt-react";
import { TimerIcon, TimerOffIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useId, useState } from "react";
import { Button } from "../../components/ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../components/ui/number-field";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { Switch } from "../../components/ui/switch";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { commitNumberFieldOnEnter } from "../../components/settings/commitNumberFieldOnEnter";
import { useVoiceReviewHoldSettings } from "../../components/voiceReview/useVoiceReview";
import {
  clampReviewTime,
  formatReviewTimeLong,
  formatReviewTimeShort,
  REVIEW_TIME_DEFAULT_SECONDS,
  REVIEW_TIME_MAX_SECONDS,
  REVIEW_TIME_PRESETS,
  ReviewTimeContext,
  useReviewTime,
  useReviewTimeStates,
  type ReviewTimeSaveOutcome,
} from "./reviewTime";

/** Reads one environment's review time into the page store while its prompt review is shown. */
export function ReviewTimeSource({
  environmentId,
  supported,
  revision,
}: {
  readonly environmentId: EnvironmentId;
  /** The server advertises the review time routes. */
  readonly supported: boolean;
  /** Bumped by "Check again" so a fresh read follows. */
  readonly revision: number;
}) {
  const store = useContext(ReviewTimeContext);
  const api = useVoiceReviewHoldSettings(environmentId);
  const read = useEffectEvent(() => api.read());
  const update = useEffectEvent((payload: Parameters<typeof api.update>[0]) => api.update(payload));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register this environment's review time reader with the page store, and withdraw it on unmount.
  useEffect(() => {
    if (!store) return;
    return store.attach(environmentId, supported ? { read, update } : null);
  }, [store, environmentId, supported]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- "Check again" bumps the revision; read the value in effect once more.
  useEffect(() => {
    if (revision > 0) void store?.load(environmentId);
  }, [store, environmentId, revision]);
  return null;
}

export interface ReviewTimeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * The review time preference, reachable from Prompts whether or not anything is waiting. One
 * button opens an editor for each environment whose prompt review is configured.
 */
export function ReviewTimeControl({
  environments,
}: {
  readonly environments: readonly ReviewTimeEnvironment[];
}) {
  const gt = useGT();
  const states = useReviewTimeStates();
  const [open, setOpen] = useState(false);
  const only = environments.length === 1 ? states.get(environments[0]!.environmentId) : undefined;
  const value = only?.status === "ready" ? formatReviewTimeShort(only.settings.hold_seconds) : null;
  const off = only?.status === "ready" && only.settings.hold_seconds === 0;
  // Only a source that serves review time is known to keep prompts until someone sends them.
  const manualSend =
    environments.length > 0 &&
    environments.every(({ environmentId }) => states.get(environmentId)?.status === "ready");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            aria-label={value === null ? gt`Review time` : gt`Review time: ${{ value }}`}
          />
        }
      >
        {off ? <TimerOffIcon aria-hidden /> : <TimerIcon aria-hidden />}
        <span className="max-sm:sr-only">{gt`Review time`}</span>
        {value === null ? null : (
          <span className="tabular-nums text-muted-foreground">{value}</span>
        )}
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" aria-label={gt`Review time`}>
        <div className="flex w-full flex-col gap-4">
          <div className="space-y-1.5">
            <PopoverTitle>{gt`Review time`}</PopoverTitle>
            <p className="text-xs text-muted-foreground">
              {manualSend
                ? gt`A countdown on new voice prompts while you check them. Prompts never send by themselves: when it ends they wait for Send now.`
                : gt`A countdown on new voice prompts while you check them.`}
            </p>
          </div>
          {environments.map((environment) => (
            <ReviewTimeEditor
              key={environment.environmentId}
              environment={environment}
              labelled={environments.length > 1}
              onDone={() => setOpen(false)}
            />
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

type Notice = { readonly tone: "success" | "warning"; readonly text: string };

function ReviewTimeEditor({
  environment,
  labelled,
  onDone,
}: {
  readonly environment: ReviewTimeEnvironment;
  readonly labelled: boolean;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const store = useContext(ReviewTimeContext);
  const state = useReviewTime(environment.environmentId);
  const id = useId();
  // Held here so a save that remounts the editor at the new revision keeps its confirmation.
  const [notice, setNotice] = useState<Notice | null>(null);
  const label = environment.label;
  if (!store || state === undefined || state.status === "loading") {
    return (
      <section aria-labelledby={labelled ? `${id}-label` : undefined} className="space-y-2">
        {labelled ? <EditorLabel id={`${id}-label`} label={label} /> : null}
        <p role="status" className="text-sm text-muted-foreground">
          {gt`Loading review time…`}
        </p>
      </section>
    );
  }
  if (state.status === "unsupported") {
    return (
      <section aria-labelledby={labelled ? `${id}-label` : undefined} className="space-y-2">
        {labelled ? <EditorLabel id={`${id}-label`} label={label} /> : null}
        <p className="text-sm text-muted-foreground">
          {gt`Review time can't be changed on ${{ label }} yet. Its prompt source keeps its own countdown.`}
        </p>
      </section>
    );
  }
  if (state.status === "failed") {
    return (
      <section aria-labelledby={labelled ? `${id}-label` : undefined} className="space-y-2">
        {labelled ? <EditorLabel id={`${id}-label`} label={label} /> : null}
        <p role="alert" className="text-sm">
          {gt`Review time on ${{ label }} could not be loaded.`}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void store.load(environment.environmentId)}
        >
          {gt`Try again`}
        </Button>
      </section>
    );
  }
  return (
    <ReadyReviewTimeEditor
      key={`${state.settings.revision}`}
      environment={environment}
      labelled={labelled}
      settings={state.settings}
      notice={notice}
      onNotice={setNotice}
      onDone={onDone}
    />
  );
}

function EditorLabel({ id, label }: { readonly id: string; readonly label: string }) {
  return (
    <h3 id={id} className="text-xs font-medium text-muted-foreground">
      {label}
    </h3>
  );
}

function ReadyReviewTimeEditor({
  environment,
  labelled,
  settings,
  notice,
  onNotice: setNotice,
  onDone,
}: {
  readonly environment: ReviewTimeEnvironment;
  readonly labelled: boolean;
  readonly settings: VoiceReviewHoldSettings;
  readonly notice: Notice | null;
  readonly onNotice: (notice: Notice | null) => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const store = useContext(ReviewTimeContext)!;
  const id = useId();
  const saved = settings.hold_seconds;
  // A source's older timer can exceed what this control sets; editing starts from the maximum.
  const outOfRange = saved > REVIEW_TIME_MAX_SECONDS;
  const [enabled, setEnabled] = useState(saved !== 0);
  const [seconds, setSeconds] = useState<number | null>(
    saved === 0 ? REVIEW_TIME_DEFAULT_SECONDS : Math.min(saved, REVIEW_TIME_MAX_SECONDS),
  );
  const [saving, setSaving] = useState(false);
  const chosen = enabled ? clampReviewTime(seconds ?? REVIEW_TIME_DEFAULT_SECONDS) : 0;
  const changed = chosen !== saved;
  const effect = (value: number) =>
    value === 0
      ? gt`New prompts wait for you with no countdown.`
      : gt`New prompts count down from ${{ duration: formatReviewTimeLong(value) }}, then wait for you.`;
  const describe = (outcome: ReviewTimeSaveOutcome): Notice => {
    switch (outcome.kind) {
      case "saved":
        return {
          tone: "success",
          text: gt`Saved. ${{ effect: effect(outcome.settings.hold_seconds) }}`,
        };
      case "conflict":
        return {
          tone: "warning",
          text:
            outcome.settings === null
              ? gt`Review time changed somewhere else, and the current value could not be read. Not saved.`
              : gt`Review time was changed somewhere else to ${{ value: formatReviewTimeLong(outcome.settings.hold_seconds) }}. Not saved.`,
        };
      case "forbidden":
        return {
          tone: "warning",
          text: gt`Changing review time isn't permitted here. It needs pause and resume access.`,
        };
      case "failed":
        return {
          tone: "warning",
          text:
            outcome.settings === null
              ? gt`Could not save, and the current review time could not be confirmed.`
              : gt`Could not save. Review time is still ${{ value: formatReviewTimeLong(outcome.settings.hold_seconds) }}.`,
        };
    }
  };
  const save = async () => {
    if (saving || !changed) return;
    setSaving(true);
    setNotice(null);
    const outcome = await store.save(environment.environmentId, chosen, settings.revision);
    setSaving(false);
    // A newer revision remounts this editor, which shows the value now in effect.
    setNotice(describe(outcome));
  };
  const reset = () => {
    setEnabled(saved !== 0);
    setSeconds(
      saved === 0 ? REVIEW_TIME_DEFAULT_SECONDS : Math.min(saved, REVIEW_TIME_MAX_SECONDS),
    );
  };
  return (
    <section
      aria-labelledby={labelled ? `${id}-label` : undefined}
      aria-busy={saving || undefined}
      className="space-y-3"
    >
      {labelled ? <EditorLabel id={`${id}-label`} label={environment.label} /> : null}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <label htmlFor={`${id}-countdown`} className="block text-sm font-medium">
            {gt`Show a countdown`}
          </label>
          <p id={`${id}-effect`} className="text-xs text-muted-foreground">
            {effect(chosen)}
          </p>
        </div>
        <Switch
          id={`${id}-countdown`}
          aria-describedby={`${id}-effect`}
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) => {
            setEnabled(Boolean(checked));
            setNotice(null);
          }}
        />
      </div>
      {enabled ? (
        <div className="flex flex-wrap items-center gap-2">
          <NumberField
            size="sm"
            className="w-28"
            min={1}
            max={REVIEW_TIME_MAX_SECONDS}
            step={1}
            value={seconds}
            disabled={saving}
            onValueChange={(value) => {
              setSeconds(value);
              setNotice(null);
            }}
            onValueCommitted={(value) =>
              setSeconds(value === null ? REVIEW_TIME_DEFAULT_SECONDS : clampReviewTime(value))
            }
          >
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label={gt`Fewer seconds`} />
              <NumberFieldInput
                aria-label={gt`Countdown seconds`}
                onKeyDown={commitNumberFieldOnEnter}
              />
              <NumberFieldIncrement aria-label={gt`More seconds`} />
            </NumberFieldGroup>
          </NumberField>
          <span className="text-sm text-muted-foreground">{gt`seconds`}</span>
          <ToggleGroup
            aria-label={gt`Common review times`}
            variant="segmented"
            className="ms-auto"
            value={REVIEW_TIME_PRESETS.some((preset) => preset === chosen) ? [String(chosen)] : []}
            onValueChange={(next) => {
              const preset = Number(next[0]);
              if (REVIEW_TIME_PRESETS.some((value) => value === preset)) {
                setSeconds(preset);
                setNotice(null);
              }
            }}
          >
            {REVIEW_TIME_PRESETS.map((preset) => (
              <Toggle
                key={preset}
                value={String(preset)}
                disabled={saving}
                aria-label={gt`${{ duration: formatReviewTimeLong(preset) }}`}
              >
                {preset}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
      ) : null}
      {outOfRange ? (
        <p className="text-xs text-muted-foreground">
          {gt`The source currently waits ${{ value: formatReviewTimeLong(saved) }}. Choose up to ${{ max: formatReviewTimeLong(REVIEW_TIME_MAX_SECONDS) }}, or turn the countdown off.`}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {gt`Applies to new prompts. Prompts already waiting keep their countdown.`}
      </p>
      {notice ? (
        <p
          role={notice.tone === "warning" ? "alert" : "status"}
          className={
            notice.tone === "warning"
              ? "text-sm text-warning-foreground"
              : "text-sm text-success-foreground"
          }
        >
          {notice.text}
        </p>
      ) : null}
      {changed ? (
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => {
              reset();
              setNotice(null);
            }}
          >
            {gt`Cancel`}
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? gt`Saving…` : gt`Save`}
          </Button>
        </div>
      ) : notice?.tone === "success" ? (
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={onDone}>
            {gt`Done`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
