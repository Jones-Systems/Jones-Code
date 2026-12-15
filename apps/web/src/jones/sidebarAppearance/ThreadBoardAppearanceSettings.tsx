import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useId, useState, type CSSProperties } from "react";
import { SettingResetButton, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  SettingsDisclosure,
  SettingsItemRow,
  SettingsSegmented,
  SettingsSlider,
} from "../settings/settingsKit";
import { PersonalSidebarGroupHeader } from "../workstreams/PersonalSidebarGroupHeader";
import { PersonalStatusPill } from "../workstreams/PersonalStatusPill";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import { ThreadStatusFilterPill } from "../threadStatusFilter/ThreadStatusFilterPill";
import type { ThreadStatusFilter } from "../threadStatusFilter/model";
import { sidebarAppearanceScope, type SidebarAppearance } from "./model";
import { SidebarAppearanceOverride } from "./SidebarAppearanceContext";
import {
  RESET_RUNNING_AGENTS_PILL_APPEARANCE,
  RunningAgentsPillAppearanceControls,
  countCustomRunningAgentsPillSettings,
} from "./RunningAgentsPillAppearanceControls";
import {
  RESET_STATUS_PILL_APPEARANCE,
  StatusPillAppearanceControls,
  countCustomStatusPillSettings,
} from "./StatusPillAppearanceControls";
import {
  THREAD_BOARD_MEASUREMENTS,
  ThreadBoardColor,
  getThreadBoardMeasurementStep,
  threadBoardAppearanceScope,
  type ThreadBoardAppearance,
  type ThreadBoardColorKey,
  type ThreadBoardMeasurement,
} from "./threadBoardAppearance";
import { useSidebarAppearanceStore } from "./useSidebarAppearanceStore";
import { useThreadBoardAppearanceControls } from "./useThreadBoardAppearance";
import "./sidebarAppearance.cards.css";
import "./sidebarAppearance.workstreams.css";

const measurementGroups = [
  {
    title: "Thread cards",
    fields: [
      ["cardScale", "Card size", "slider"],
      ["cardPadding", "Card padding"],
      ["cardGap", "Spacing between cards"],
      ["cardTitleSize", "Thread title size"],
      ["cardTitleWeight", "Thread title weight", "slider"],
      ["cardMetaSize", "Project and metadata text size"],
      ["cardBorderWidth", "Card border width"],
      ["cardBorderOpacity", "Card border opacity", "slider"],
    ],
    extraKeys: [],
  },
  {
    title: "Workstream sections",
    fields: [
      ["groupBorderWidth", "Section border width"],
      ["groupBorderOpacity", "Section border opacity", "slider"],
      ["tintOpacity", "Workstream tint opacity", "slider"],
      ["tintBrightness", "Workstream tint brightness", "slider"],
    ],
    extraKeys: ["background", "unassignedBackground"],
  },
  {
    title: "Workstream headers and filters",
    fields: [
      ["headerIconSize", "Workstream icon size", "slider"],
      ["headerTitleSize", "Workstream title size"],
      ["headerWrappedTitleSize", "Wrapped title size", "slider"],
      ["headerTitleWeight", "Workstream title weight", "slider"],
      ["headerPadding", "Vertical header padding"],
      ["headerWrappedPadding", "Wrapped vertical padding", "slider"],
      ["headerPaddingInline", "Horizontal header padding"],
      ["headerGap", "Header title and filter spacing"],
      ["countSize", "Failed and total count size"],
      ["countGap", "Failed and total count spacing"],
    ],
    extraKeys: ["headerIconFit", "headerTitleLines", "headerIconAlign", "filterSpacing"],
  },
] as const satisfies ReadonlyArray<{
  title: string;
  fields: ReadonlyArray<readonly [ThreadBoardMeasurement, string, "slider"?]>;
  /** Other settings in the same fold, counted in its summary. */
  extraKeys: ReadonlyArray<keyof ThreadBoardAppearance>;
}>;

function measurementDefault(
  key: ThreadBoardMeasurement,
  sidebar: SidebarAppearance,
  board: ThreadBoardAppearance,
) {
  if (key === "cardScale") return Math.round(sidebar.cardScale * 100);
  if (key === "cardPadding") return Math.round(8 * sidebar.cardScale);
  if (key === "cardTitleSize") return Math.round(14 * sidebar.cardScale);
  if (key === "cardMetaSize") return Math.round(12 * sidebar.cardScale);
  if (key === "headerPadding") return { tight: 3, default: 4, roomy: 6 }[sidebar.workstreamSpacing];
  if (key === "headerWrappedPadding") {
    return board.headerPadding ?? { tight: 3, default: 4, roomy: 6 }[sidebar.workstreamSpacing];
  }
  if (key === "headerWrappedTitleSize") {
    return board.headerTitleSize ?? THREAD_BOARD_MEASUREMENTS.headerTitleSize.initial;
  }
  if (key === "headerTitleWeight") {
    return { regular: 400, medium: 500, default: 600 }[sidebar.workstreamTitleWeight];
  }
  return THREAD_BOARD_MEASUREMENTS[key].initial;
}

function ResetTitle({
  label,
  htmlFor,
  resetLabel,
  onReset,
}: {
  label: string;
  htmlFor?: string;
  /** Present when the setting differs from its default. */
  resetLabel?: string | undefined;
  onReset: () => void;
}) {
  return (
    <>
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      {resetLabel ? <SettingResetButton ariaLabel={resetLabel} onClick={onReset} /> : null}
    </>
  );
}

function ChoiceRow<Value extends string>({
  label,
  help,
  value,
  initial,
  options,
  onChange,
}: {
  label: string;
  help?: string;
  value: Value | undefined;
  initial: Value;
  options: ReadonlyArray<readonly [Value, string]>;
  onChange: (value: Value | undefined) => void;
}) {
  const gt = useGT();
  const helpId = useId();
  return (
    <SettingsItemRow
      inset
      title={
        <ResetTitle
          label={label}
          resetLabel={value !== undefined ? gt`Reset ${{ label: label.toLowerCase() }}` : undefined}
          onReset={() => onChange(undefined)}
        />
      }
      description={help ? <span id={helpId}>{help}</span> : undefined}
      control={
        <SettingsSegmented
          label={label}
          value={value ?? initial}
          options={options}
          {...(help ? { "aria-describedby": helpId } : {})}
          onChange={(next) => onChange(next === initial ? undefined : next)}
        />
      }
    />
  );
}

function MeasurementRow({
  measurement,
  label,
  slider,
  value,
  initial,
  onChange,
}: {
  measurement: ThreadBoardMeasurement;
  label: string;
  slider: boolean;
  value: number | undefined;
  initial: number;
  onChange: (value: number | undefined) => void;
}) {
  const gt = useGT();
  const { min, max, unit } = THREAD_BOARD_MEASUREMENTS[measurement];
  const shown = value ?? initial;
  const id = `thread-board-${measurement}`;
  return (
    <SettingsItemRow
      inset
      title={
        <ResetTitle
          label={label}
          htmlFor={id}
          resetLabel={value !== undefined ? gt`Reset ${{ label: label.toLowerCase() }}` : undefined}
          onReset={() => onChange(undefined)}
        />
      }
      control={
        slider ? (
          <SettingsSlider
            id={id}
            label={label}
            value={shown}
            min={min}
            max={max}
            step={getThreadBoardMeasurementStep(measurement)}
            display={`${shown}${unit}`}
            valueText={`${shown}${unit}`}
            onChange={onChange}
          />
        ) : (
          <div className="flex items-center gap-2">
            <div className="w-20">
              <Input
                key={shown}
                id={id}
                type="number"
                size="sm"
                min={min}
                max={max}
                step={1}
                defaultValue={shown}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    event.currentTarget.value = String(shown);
                    event.currentTarget.blur();
                  }
                }}
                onBlur={(event) => {
                  const input = event.currentTarget;
                  if (input.validity.valid && Number.isInteger(input.valueAsNumber)) {
                    if (input.valueAsNumber !== shown) onChange(input.valueAsNumber);
                  } else {
                    input.value = String(shown);
                  }
                }}
              />
            </div>
            <span className="w-5 text-xs text-muted-foreground">{unit}</span>
          </div>
        )
      }
    />
  );
}

const isColor = Schema.is(ThreadBoardColor);

function ColorRow({
  field,
  title,
  value,
  onChange,
}: {
  field: ThreadBoardColorKey;
  title: string;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const gt = useGT();
  const id = `thread-board-${field}`;
  return (
    <SettingsItemRow
      inset
      title={
        <ResetTitle
          label={title}
          htmlFor={id}
          resetLabel={value !== undefined ? gt`Reset ${{ label: title.toLowerCase() }}` : undefined}
          onReset={() => onChange(undefined)}
        />
      }
      control={
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label={`Pick ${title.toLowerCase()}`}
            className="size-7 shrink-0 cursor-pointer rounded-md border border-input bg-background p-0.5 shadow-xs/5 dark:bg-input/32 [&::-moz-color-swatch]:rounded-sm [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:rounded-sm [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
            value={value ?? "#283244"}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
          <div className="w-28">
            <Input
              key={value ?? "theme"}
              id={id}
              size="sm"
              placeholder={field === "background" ? "Theme" : "Board color"}
              defaultValue={value ?? ""}
              spellCheck={false}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              onBlur={(event) => {
                const input = event.currentTarget;
                const text = input.value.trim();
                if (text === "") {
                  if (value !== undefined) onChange(undefined);
                } else if (isColor(text)) {
                  onChange(text.toLowerCase());
                } else {
                  input.value = value ?? "";
                }
              }}
            />
          </div>
        </div>
      }
    />
  );
}

type PreviewState = "idle" | "done" | "hide-working" | "pinned";

function ThreadBoardPreview({
  board,
  sidebar,
}: {
  board: ThreadBoardAppearance;
  sidebar: SidebarAppearance;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  const [filter, setFilter] = useState<PersonalStatusFilter | null>(null);
  const previewPillFilter: ThreadStatusFilter =
    filter === "working" ||
    filter === "input" ||
    filter === "done" ||
    filter === "hide-working" ||
    filter === "pinned"
      ? filter
      : "all";
  const showStatus = (status: "done" | "failed") =>
    !collapsed &&
    (filter === null ||
      filter === "all" ||
      filter === status ||
      (filter === "pinned" && status === "done") ||
      (filter.startsWith("hide-") && filter !== `hide-${status}`));
  const sidebarScope = sidebarAppearanceScope(sidebar);
  const boardScope = threadBoardAppearanceScope(board);
  const previewStates: ReadonlyArray<readonly [PreviewState, string]> = [
    ["idle", gt`Idle`],
    ["done", gt`Done`],
    ["hide-working", gt`2× Hide`],
    ["pinned", gt`3× Pinned`],
  ];
  const activePreviewState: PreviewState | null =
    filter === null
      ? "idle"
      : filter === "done" || filter === "hide-working" || filter === "pinned"
        ? filter
        : null;
  const card = (title: string, metadata: string) => (
    <div data-jones-sidebar-card>
      <div data-jones-sidebar-card-surface className="rounded-lg">
        <div
          data-jones-sidebar-card-content
          className="flex h-[4.875rem] flex-col justify-center gap-1 px-2.5 py-1.5"
        >
          <span data-jones-sidebar-card-topline className="truncate text-xs text-secondary-label">
            {metadata}
          </span>
          <span
            data-jones-thread-title="receded"
            data-jones-thread-title-branch="card"
            className="truncate text-sm text-foreground/75"
          >
            {title}
          </span>
        </div>
      </div>
    </div>
  );
  const sampleIcon = (label: string, background: string, color: string) => (
    <span
      className="inline-flex size-full items-center justify-center font-bold tracking-tight"
      style={{ backgroundColor: background, color, fontSize: "0.75rem" }}
    >
      {label}
    </span>
  );
  return (
    <SidebarAppearanceOverride value={sidebar}>
      <div className="space-y-3">
        <div
          {...sidebarScope.attributes}
          {...boardScope.attributes}
          style={
            {
              "--jones-board-background": "var(--sidebar)",
              ...sidebarScope.variables,
              ...boardScope.variables,
            } as CSSProperties
          }
          data-jones-thread-board
          className="max-w-80 space-y-2 rounded-lg bg-sidebar p-2 text-sidebar-foreground ring-1 ring-border/50"
        >
          <div
            data-jones-board-preview-pills
            className="space-y-1.5 rounded-md border border-border/50 bg-background/20 p-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-2xs font-medium text-sidebar-muted-foreground">
                <T>Top bar</T>
              </span>
              <ThreadStatusFilterPill
                counts={{ working: 15, input: 9, done: 43 }}
                filter={previewPillFilter}
                boardAppearance={board}
                onCycle={() =>
                  setFilter(
                    previewPillFilter === "all"
                      ? "working"
                      : previewPillFilter === "working"
                        ? "input"
                        : previewPillFilter === "input"
                          ? "done"
                          : null,
                  )
                }
                onHideWorking={() => setFilter("hide-working")}
                onPinnedOnly={() => setFilter("pinned")}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-2xs font-medium text-sidebar-muted-foreground">
                <T>Workstreams</T>
              </span>
              <PersonalStatusPill
                surface="header"
                summary={{ running: 9, attention: 9, done: 42 }}
                statusFilter={filter}
                boardAppearance={board}
                onStatusFilterChange={setFilter}
              />
            </div>
          </div>
          <section
            data-jones-board-section="workstream"
            className="rounded-lg"
            style={
              {
                "--jones-board-section-accent": "#8a6be8",
                "--jones-board-section-rail": "#8a6be8",
              } as CSSProperties
            }
          >
            <PersonalSidebarGroupHeader
              name="Workstreams & Thread Experience"
              nameIcon={sampleIcon("T3", "#2f57e0", "#ffffff")}
              collapsed={true}
              onToggle={() => undefined}
              summary={{ total: 3, running: 0, attention: 0, failed: 1, done: 2 }}
            />
          </section>
          <section
            data-jones-board-section="workstream"
            className="rounded-lg"
            style={
              {
                "--jones-board-section-accent": "#38bda9",
                "--jones-board-section-rail": "#38bda9",
              } as CSSProperties
            }
          >
            <PersonalSidebarGroupHeader
              name="CI & Test Efficiency"
              nameIcon={sampleIcon("FM", "#3a3319", "#e5c758")}
              collapsed={collapsed}
              onToggle={() => setCollapsed((value) => !value)}
              summary={{ total: 2, running: 0, attention: 0, failed: 1, done: 1 }}
              statusFilter={filter}
              onStatusFilterChange={setFilter}
            />
            {showStatus("done") ? card("Assess CI performance", "Jones Code · Done") : null}
            {showStatus("failed") ? card("Run build verification", "Jones Code · Failed") : null}
          </section>
          <section data-jones-board-section="unassigned" className="rounded-lg">
            <div
              data-jones-board-unassigned-header
              className="flex items-center justify-between px-2 py-1 text-sm"
            >
              <span>Unassigned</span>
              <span data-jones-board-count>1 thread</span>
            </div>
            {card("Follow up on build results", "Jones Code · Laptop")}
          </section>
        </div>
        <ToggleGroup
          aria-label={gt`Preview filter state`}
          value={activePreviewState ? [activePreviewState] : []}
          className="max-w-full flex-wrap"
          onValueChange={(values) => {
            const next = previewStates.find(([state]) => state === values[0])?.[0];
            if (next !== undefined) setFilter(next === "idle" ? null : next);
          }}
        >
          {previewStates.map(([state, stateLabel]) => (
            <Toggle key={state} value={state}>
              {stateLabel}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
    </SidebarAppearanceOverride>
  );
}

export function ThreadBoardAppearanceSettings() {
  const gt = useGT();
  const { appearance, set, patch, reset, saveFailed } = useThreadBoardAppearanceControls();
  const { stored: sidebar } = useSidebarAppearanceStore();
  const [message, setMessage] = useState("");
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("thread board appearance settings"),
    onCopy: () => setMessage("Appearance settings copied."),
    onError: () => setMessage("Couldn’t copy appearance settings."),
  });
  const customizedSummary = (count: number) =>
    count === 0 ? gt`Default` : gt`${{ count }} customized`;
  const statusPillCustomized = countCustomStatusPillSettings(appearance);
  const agentsPillCustomized = countCustomRunningAgentsPillSettings(appearance);

  return (
    <SettingsSection
      id="thread-board-appearance"
      title="Thread board"
      description={gt`Changes apply immediately and are saved in this browser profile. Right-click a Workstream and choose Change color to set its individual color.`}
      headerAction={
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              copyToClipboard(
                JSON.stringify({ version: 1, board: appearance, sidebar }, null, 2),
                undefined,
              )
            }
          >
            {isCopied ? gt`Copied` : gt`Copy appearance settings`}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              reset();
              setMessage("");
            }}
            disabled={Object.keys(appearance).length === 0}
          >
            <T>Reset board settings</T>
          </Button>
        </div>
      }
    >
      <div className="@container/thread-board">
        <div className="grid grid-cols-1 @min-[46rem]/thread-board:grid-cols-[minmax(0,1fr)_20rem]">
          <aside
            role="group"
            aria-label="Thread board preview"
            className="min-w-0 border-b border-border/50 px-3 py-3 sm:px-4 @min-[46rem]/thread-board:col-start-2 @min-[46rem]/thread-board:row-start-1 @min-[46rem]/thread-board:border-s @min-[46rem]/thread-board:border-b-0"
          >
            <div className="space-y-2 @min-[46rem]/thread-board:sticky @min-[46rem]/thread-board:top-4">
              <p className="text-xs font-medium text-muted-foreground">Preview</p>
              <ThreadBoardPreview board={appearance} sidebar={sidebar} />
              <p role="status" className="min-h-4 text-xs text-muted-foreground">
                {saveFailed ? "Couldn’t save appearance settings." : message}
              </p>
            </div>
          </aside>
          <div className="min-w-0 *:not-first:border-t *:not-first:border-border/50 @min-[46rem]/thread-board:col-start-1 @min-[46rem]/thread-board:row-start-1">
            <SettingsDisclosure
              title={<T>Status filter pills</T>}
              summary={customizedSummary(statusPillCustomized)}
              control={
                statusPillCustomized > 0 ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Reset status filter pills`}
                    onClick={() => patch(RESET_STATUS_PILL_APPEARANCE)}
                  >
                    <T>Reset</T>
                  </Button>
                ) : null
              }
            >
              <StatusPillAppearanceControls
                appearance={appearance}
                onSet={set}
                onPatch={patch}
                variant="settings"
                idPrefix="thread-board"
              />
            </SettingsDisclosure>
            <SettingsDisclosure
              title={<T>Agents pill &amp; Jarvis status</T>}
              summary={customizedSummary(agentsPillCustomized)}
              control={
                agentsPillCustomized > 0 ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Reset agents pill and Jarvis appearance`}
                    onClick={() => patch(RESET_RUNNING_AGENTS_PILL_APPEARANCE)}
                  >
                    <T>Reset</T>
                  </Button>
                ) : null
              }
            >
              <RunningAgentsPillAppearanceControls
                appearance={appearance}
                onSet={set}
                onPatch={patch}
                variant="settings"
                idPrefix="thread-board-agents"
                showReset={false}
              />
            </SettingsDisclosure>
            {measurementGroups.map(({ title, fields, extraKeys }) => (
              <SettingsDisclosure
                key={title}
                title={title}
                summary={customizedSummary(
                  [...fields.map(([measurement]) => measurement), ...extraKeys].filter(
                    (key) => appearance[key] !== undefined,
                  ).length,
                )}
              >
                {fields.map(([measurement, label, control]) => (
                  <MeasurementRow
                    key={measurement}
                    measurement={measurement}
                    label={label}
                    slider={control === "slider"}
                    value={appearance[measurement]}
                    initial={measurementDefault(measurement, sidebar, appearance)}
                    onChange={(value) => set(measurement, value)}
                  />
                ))}
                {title === "Workstream sections" ? (
                  <>
                    <ColorRow
                      field="background"
                      title="Board background"
                      value={appearance.background}
                      onChange={(value) => set("background", value)}
                    />
                    <ColorRow
                      field="unassignedBackground"
                      title="Unassigned background"
                      value={appearance.unassignedBackground}
                      onChange={(value) => set("unassignedBackground", value)}
                    />
                  </>
                ) : null}
                {title === "Workstream headers and filters" ? (
                  <>
                    <ChoiceRow
                      label={gt`Workstream icon fit`}
                      value={appearance.headerIconFit}
                      initial="tight"
                      options={[
                        ["padded", gt`Padded`],
                        ["tight", gt`Tight inset`],
                        ["flush", gt`Flush tile`],
                      ]}
                      onChange={(value) => set("headerIconFit", value)}
                    />
                    <ChoiceRow
                      label={gt`Workstream title wrapping`}
                      help={gt`2-line wrapping uses the wrapped title size and wrapped vertical padding when a title wraps.`}
                      value={appearance.headerTitleLines}
                      initial="1"
                      options={[
                        ["1", gt`1 line`],
                        ["2", gt`2 lines`],
                        ["2-uniform", gt`2 lines (uniform)`],
                      ]}
                      onChange={(value) => set("headerTitleLines", value)}
                    />
                    <ChoiceRow
                      label={gt`Workstream icon alignment`}
                      value={appearance.headerIconAlign}
                      initial="center"
                      options={[
                        ["center", gt`Center`],
                        ["top", gt`Top`],
                      ]}
                      onChange={(value) => set("headerIconAlign", value)}
                    />
                    <SettingsItemRow
                      inset
                      title={<T>Keep filter spacing fixed</T>}
                      description={
                        <T>Adaptive spacing can tighten to make room for long Workstream names.</T>
                      }
                      control={
                        <Switch
                          size="sm"
                          aria-label={gt`Keep filter spacing fixed`}
                          checked={appearance.filterSpacing === "fixed"}
                          onCheckedChange={(checked) =>
                            set("filterSpacing", checked ? "fixed" : undefined)
                          }
                        />
                      }
                    />
                  </>
                ) : null}
              </SettingsDisclosure>
            ))}
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}
