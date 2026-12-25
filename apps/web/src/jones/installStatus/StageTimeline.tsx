import type {
  StageKey,
  StageStatus,
  StageTimelineView,
  StageView,
} from "@t3tools/client-runtime/jones/install-plan";
import { CheckIcon, MinusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { msg, T, useGT, useMessages, type M } from "gt-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { formatElapsed, heardAgoLabel } from "./copy";
import { Elapsed } from "./Elapsed";
import { ProgressSteps } from "./ProgressSteps";
import { StatusBadge, TechnicalDetails } from "./StatusParts";
import type { StatusTone } from "./statusSummary";

const STAGE_NAME = {
  setup: msg("Setup"),
  download: msg("Download"),
  install: msg("Install"),
} as const;
const STATUS_LABEL = {
  pending: msg("Not started"),
  active: msg("Running"),
  done: msg("Done"),
  failed: msg("Failed"),
  held: msg("Needs review"),
  skipped: msg("Not needed"),
} as const;
const STATUS_TONE: Record<StageStatus, StatusTone> = {
  pending: "neutral",
  active: "info",
  done: "success",
  failed: "destructive",
  held: "warning",
  skipped: "neutral",
};
const SKIP_TEXT = {
  "not-needed": msg("Not needed"),
  "already-staged": msg("Already staged"),
  "newer-build": msg("Already on a newer build"),
} as const;

/** Whether any stage has started, so a device with nothing to show renders no timeline. */
export function stageTimelineHasData(timeline: StageTimelineView | undefined): boolean {
  return (
    timeline?.stages.some((stage) => stage.status !== "pending" && stage.status !== "skipped") ===
    true
  );
}

function skipText(stage: StageView, m: M): string {
  return m(SKIP_TEXT[stage.skipped ?? "not-needed"]);
}

/** "Setup not needed" or "Download already staged", for stages the full page folds into one line. */
function foldedText(stage: StageView, m: M): string {
  const name = m(STAGE_NAME[stage.key]);
  if (stage.skipped === "newer-build") return skipText(stage, m);
  return stage.skipped === "already-staged"
    ? m(msg`${{ name }} already staged`)
    : m(msg`${{ name }} not needed`);
}

function clockLabel(at: number | undefined): string | undefined {
  return at === undefined || !Number.isFinite(at)
    ? undefined
    : new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function StageIcon({ status }: { readonly status: StageStatus }) {
  switch (status) {
    case "done":
      return <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />;
    case "failed":
      return <XIcon aria-hidden className="size-3 shrink-0 text-destructive" />;
    case "held":
      return <TriangleAlertIcon aria-hidden className="size-3 shrink-0 text-warning" />;
    case "active":
      return <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary" />;
    case "skipped":
      return <MinusIcon aria-hidden className="size-3 shrink-0" />;
    case "pending":
      return <span aria-hidden className="size-2 shrink-0 rounded-full border border-current" />;
  }
}

/** A stage's elapsed time: live while it runs, fixed once it has finished. */
function StageTime({ stage }: { readonly stage: StageView }) {
  if (
    stage.status === "active" &&
    stage.startedAt !== undefined &&
    Number.isFinite(stage.startedAt)
  )
    return <Elapsed since={stage.startedAt} skewMs={stage.skewMs} />;
  return stage.durationMs === undefined ? null : (
    <span className="tabular-nums">{formatElapsed(stage.durationMs)}</span>
  );
}

function SetupWait({ stage }: { readonly stage: StageView }) {
  const gt = useGT();
  const now = useNowSecond();
  const wait = stage.setupWait;
  if (wait === undefined) return null;
  const remaining = wait.expiresAt - now;
  return (
    <p data-setup-wait className="text-muted-foreground">
      {heardAgoLabel(wait.lastHeardAt, now)}
      {" · "}
      {wait.expired || remaining <= 0
        ? gt`Request expired`
        : gt`Request expires in ${{ time: formatElapsed(remaining) }}`}
    </p>
  );
}

/** What one stage shows: its steps, or why it has none, plus its host error when no step carries it. */
function StageBody({ stage }: { readonly stage: StageView }) {
  const m = useMessages();
  if (stage.status === "skipped")
    return (
      <p data-stage-note className="text-muted-foreground">
        {skipText(stage, m)}
      </p>
    );
  if (stage.status === "pending")
    return (
      <p data-stage-note className="text-muted-foreground">
        <T>Not started</T>
      </p>
    );
  const hasSteps = stage.view !== undefined && stage.steps.length > 0;
  return (
    <div className="space-y-1.5" data-stage-body={stage.key} data-steps-source={stage.stepsSource}>
      {hasSteps ? <ProgressSteps progress={stage.view!} /> : null}
      {!hasSteps && stage.note !== undefined ? (
        <p data-stage-note className="text-muted-foreground">
          {stage.note}
        </p>
      ) : null}
      {!hasSteps && stage.error !== undefined ? (
        <p
          role="status"
          className={stage.status === "failed" ? "text-destructive" : "text-warning"}
        >
          {stage.error.message}
        </p>
      ) : null}
      <SetupWait stage={stage} />
    </div>
  );
}

function StageChip({
  stage,
  selected,
  tabId,
  panelId,
  onSelect,
  buttonRef,
}: {
  readonly stage: StageView;
  readonly selected: boolean;
  readonly tabId: string;
  readonly panelId: string;
  readonly onSelect: () => void;
  readonly buttonRef: (element: HTMLButtonElement | null) => void;
}) {
  const m = useMessages();
  const quiet = stage.status === "skipped" || stage.status === "pending";
  const hint =
    stage.status === "skipped"
      ? skipText(stage, m)
      : stage.status === "pending"
        ? m(STATUS_LABEL.pending)
        : null;
  const chip = (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={tabId}
      aria-selected={selected}
      aria-controls={panelId}
      tabIndex={selected ? 0 : -1}
      data-stage-chip={stage.key}
      data-stage-status={stage.status}
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs leading-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-border bg-muted text-foreground" : "border-transparent",
        quiet && "text-muted-foreground",
        !selected && !quiet && "hover:bg-muted/60",
      )}
      onClick={onSelect}
    >
      <StageIcon status={stage.status} />
      <span>{m(STAGE_NAME[stage.key])}</span>
      <span className="sr-only">
        {" "}
        {stage.status === "skipped" ? skipText(stage, m) : m(STATUS_LABEL[stage.status])}
      </span>
      {stage.status === "skipped" ? null : (
        <span className="tabular-nums">
          <StageTime stage={stage} />
        </span>
      )}
    </button>
  );
  if (hint === null) return chip;
  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top">{hint}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The device's Setup, Download and Install stages. In the 320px sidebar card a row of stage chips
 * switches one stage's steps at a time; the full page lists every started stage expanded.
 * `selectedOperationId` follows an archived attempt picker, and `onSelectOperation` lets a stage
 * choice select that attempt in turn.
 */
export function StageTimeline({
  timeline,
  page,
  deviceLabel,
  selectedOperationId,
  onSelectOperation,
}: {
  readonly timeline: StageTimelineView;
  readonly page: boolean;
  readonly deviceLabel: string;
  readonly selectedOperationId?: string | undefined;
  readonly onSelectOperation?: ((operationId: string) => void) | undefined;
}) {
  return page ? (
    <StageList
      timeline={timeline}
      deviceLabel={deviceLabel}
      selectedOperationId={selectedOperationId}
      onSelectOperation={onSelectOperation}
    />
  ) : (
    <StageTabs
      timeline={timeline}
      selectedOperationId={selectedOperationId}
      onSelectOperation={onSelectOperation}
    />
  );
}

function StageTabs({
  timeline,
  selectedOperationId,
  onSelectOperation,
}: {
  readonly timeline: StageTimelineView;
  readonly selectedOperationId: string | undefined;
  readonly onSelectOperation: ((operationId: string) => void) | undefined;
}) {
  const gt = useGT();
  const id = useId();
  const refs = useRef(new Map<StageKey, HTMLButtonElement>());
  // A manual choice holds only while the default stage is the one it was made under, so the
  // view follows work moving on from Download to Install.
  const [choice, setChoice] = useState<{
    readonly key: StageKey;
    readonly base: StageKey;
  } | null>(null);
  const attempt =
    selectedOperationId === undefined
      ? undefined
      : timeline.stages.find((stage) => stage.operationId === selectedOperationId)?.key;
  const selectedKey =
    attempt ?? (choice?.base === timeline.defaultStage ? choice.key : timeline.defaultStage);
  const selected = timeline.stages.find((stage) => stage.key === selectedKey)!;
  const choose = (stage: StageView) => {
    setChoice({ key: stage.key, base: timeline.defaultStage });
    if (stage.operationId !== undefined) onSelectOperation?.(stage.operationId);
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = timeline.stages.map((stage) => stage.key);
    const at = keys.indexOf(selectedKey);
    const next =
      event.key === "ArrowRight"
        ? (at + 1) % keys.length
        : event.key === "ArrowLeft"
          ? (at - 1 + keys.length) % keys.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? keys.length - 1
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    choose(timeline.stages[next]!);
    refs.current.get(keys[next]!)?.focus();
  };
  const panelId = `${id}-panel`;
  return (
    <div className="space-y-2" data-stage-timeline="tabs">
      <div
        role="tablist"
        aria-label={gt`Update stages`}
        className="flex flex-wrap items-center gap-1"
        onKeyDown={move}
      >
        {timeline.stages.map((stage) => (
          <StageChip
            key={stage.key}
            stage={stage}
            selected={stage.key === selectedKey}
            tabId={`${id}-tab-${stage.key}`}
            panelId={panelId}
            onSelect={() => choose(stage)}
            buttonRef={(element) => {
              if (element === null) refs.current.delete(stage.key);
              else refs.current.set(stage.key, element);
            }}
          />
        ))}
      </div>
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={`${id}-tab-${selected.key}`}
        className="min-w-0"
      >
        <StageBody stage={selected} />
      </div>
    </div>
  );
}

function StageList({
  timeline,
  deviceLabel,
  selectedOperationId,
  onSelectOperation,
}: {
  readonly timeline: StageTimelineView;
  readonly deviceLabel: string;
  readonly selectedOperationId: string | undefined;
  readonly onSelectOperation: ((operationId: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const shown = timeline.stages.filter((stage) => stage.status !== "skipped");
  const folded = timeline.stages.filter((stage) => stage.status === "skipped");
  return (
    <div className="space-y-3" data-stage-timeline="list">
      {shown.map((stage) => {
        const operationId = stage.operationId;
        const selectable = onSelectOperation !== undefined && operationId !== undefined;
        const started = clockLabel(stage.startedAt);
        const name = m(STAGE_NAME[stage.key]);
        return (
          <section
            key={stage.key}
            aria-label={gt`${{ stage: name }} stage`}
            data-stage-section={stage.key}
            data-stage-status={stage.status}
            className="space-y-1.5"
          >
            <div className="flex min-w-0 items-center gap-2">
              {selectable ? (
                <button
                  type="button"
                  aria-pressed={operationId === selectedOperationId}
                  className="rounded-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => onSelectOperation(operationId)}
                >
                  {name}
                </button>
              ) : (
                <span className="font-medium text-foreground">{name}</span>
              )}
              <StatusBadge tone={STATUS_TONE[stage.status]}>
                {m(STATUS_LABEL[stage.status])}
              </StatusBadge>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
                {started === undefined ? null : <span data-stage-started>{started}</span>}
                <StageTime stage={stage} />
                <TechnicalDetails
                  label={gt`Technical details for ${{ device: deviceLabel }} ${{ stage: name }} stage`}
                  details={[
                    { label: gt`Stage`, value: name, copy: false },
                    ...(operationId === undefined
                      ? []
                      : [{ label: gt`Operation ID`, value: operationId }]),
                    ...(stage.error === undefined
                      ? []
                      : [{ label: gt`Status code`, value: stage.error.code }]),
                  ]}
                />
              </span>
            </div>
            <StageBody stage={stage} />
          </section>
        );
      })}
      {folded.length === 0 ? null : (
        <p data-stage-folded className="text-muted-foreground">
          {folded.map((stage) => foldedText(stage, m)).join(" · ")}
        </p>
      )}
    </div>
  );
}
