import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState, type CSSProperties } from "react";
import { SettingsSection, useSettingsSearchTarget } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  PersonalSidebarGroupHeader,
  WorkstreamRailToggle,
} from "../workstreams/PersonalSidebarGroupHeader";
import { PersonalStatusPill } from "../workstreams/PersonalStatusPill";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import { ThreadStatusFilterPill } from "../threadStatusFilter/ThreadStatusFilterPill";
import type { ThreadStatusFilter } from "../threadStatusFilter/model";
import { sidebarAppearanceScope, type SidebarAppearance } from "./model";
import { SidebarAppearanceOverride } from "./SidebarAppearanceContext";
import { RunningAgentsPillAppearanceControls } from "./RunningAgentsPillAppearanceControls";
import { StatusPillAppearanceControls } from "./StatusPillAppearanceControls";
import { ThreadStatusIconControls } from "./ThreadStatusIconControls";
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

const STATUS_ICONS_ANCHOR = "thread-status-icons";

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
  },
  {
    title: "Workstream sections",
    fields: [
      ["groupBorderWidth", "Section border width"],
      ["groupBorderOpacity", "Section border opacity", "slider"],
      ["tintOpacity", "Workstream tint opacity", "slider"],
      ["tintBrightness", "Workstream tint brightness", "slider"],
    ],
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
  },
] as const satisfies ReadonlyArray<{
  title: string;
  fields: ReadonlyArray<readonly [ThreadBoardMeasurement, string, "slider"?]>;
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

function ChoiceControl<Value extends string>({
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
  const active = value ?? initial;
  const helpId = help
    ? `thread-board-choice-${label.toLowerCase().replace(/\s+/g, "-")}`
    : undefined;
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        {value !== undefined ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Reset ${{ label: label.toLowerCase() }}`}
            onClick={() => onChange(undefined)}
          >
            <T>Reset</T>
          </Button>
        ) : null}
      </div>
      <div
        role="group"
        aria-label={label}
        aria-describedby={helpId}
        className="flex flex-wrap gap-1.5"
      >
        {options.map(([optionValue, optionLabel]) => (
          <Button
            key={optionValue}
            size="xs"
            variant={active === optionValue ? "secondary" : "outline"}
            aria-pressed={active === optionValue}
            onClick={() => onChange(optionValue === initial ? undefined : optionValue)}
          >
            {optionLabel}
          </Button>
        ))}
      </div>
      {help ? (
        <p id={helpId} className="text-xs text-muted-foreground">
          {help}
        </p>
      ) : null}
    </div>
  );
}

function MeasurementControl({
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
  const { min, max, unit } = THREAD_BOARD_MEASUREMENTS[measurement];
  const shown = value ?? initial;
  const id = `thread-board-${measurement}`;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <div className="mt-auto flex min-h-8 min-w-0 items-center gap-2">
        {slider ? (
          <>
            <input
              id={id}
              type="range"
              className="min-w-0 flex-1 cursor-pointer accent-primary"
              value={shown}
              min={min}
              max={max}
              step={getThreadBoardMeasurementStep(measurement)}
              aria-valuetext={`${shown}${unit}`}
              onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
            />
            <span aria-hidden="true" className="min-w-9 text-right text-xs tabular-nums">
              {shown}
              {unit}
            </span>
          </>
        ) : (
          <>
            <div className="w-20 shrink-0">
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
            <span className="text-xs text-muted-foreground">{unit}</span>
          </>
        )}
        <div className="ms-auto w-12 shrink-0">
          {value !== undefined ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Reset ${label.toLowerCase()}`}
              onClick={() => onChange(undefined)}
            >
              Reset
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const isColor = Schema.is(ThreadBoardColor);

function BackgroundControl({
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
  const id = `thread-board-${field}`;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {title}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="color"
          aria-label={`Pick ${title.toLowerCase()}`}
          className="h-8 w-10 cursor-pointer rounded border border-border bg-transparent"
          value={value ?? "#283244"}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        <div className="w-26">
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
        {value !== undefined ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={`Reset ${title.toLowerCase()}`}
            onClick={() => onChange(undefined)}
          >
            Reset
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ThreadBoardPreview({
  board,
  sidebar,
}: {
  board: ThreadBoardAppearance;
  sidebar: SidebarAppearance;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  const [previewFilter, setFilter] = useState<PersonalStatusFilter | "recent" | null>(null);
  // Recent belongs to the top bar; Workstream pills stay idle behind it.
  const filter = previewFilter === "recent" ? null : previewFilter;
  const previewPillFilter: ThreadStatusFilter =
    previewFilter === "recent" ||
    previewFilter === "working" ||
    previewFilter === "input" ||
    previewFilter === "done" ||
    previewFilter === "hide-working" ||
    previewFilter === "pinned"
      ? previewFilter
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
  const previewStates: ReadonlyArray<readonly [PersonalStatusFilter | "recent" | null, string]> = [
    [null, gt`Idle`],
    ["done", gt`Done`],
    ["hide-working", gt`2× Hide`],
    ["recent", gt`3× Recent`],
    ["pinned", gt`Pinned`],
  ];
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
        className="max-w-80 space-y-2 rounded-lg border border-border/60 bg-sidebar p-2 text-sidebar-foreground"
      >
        <div
          data-jones-board-preview-pills
          className="space-y-1.5 rounded-md border border-border/50 bg-background/20 p-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs font-medium text-sidebar-muted-foreground">
              <T>Top bar</T>
            </span>
            <ThreadStatusFilterPill
              counts={{ working: 15, input: 9, done: 43 }}
              total={128}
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
              onRecent={() => setFilter("recent")}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs font-medium text-sidebar-muted-foreground">
              <T>Workstreams</T>
            </span>
            <PersonalStatusPill
              surface="header"
              summary={{ running: 9, attention: 9, done: 42 }}
              statusFilter={filter}
              boardAppearance={board}
              onStatusFilterChange={setFilter}
              recent={{ capture: () => () => setFilter(null), show: () => setFilter("recent") }}
            />
          </div>
          <div
            role="group"
            aria-label={gt`Preview filter state`}
            className="flex flex-wrap gap-1 pt-0.5"
          >
            {previewStates.map(([stateValue, stateLabel]) => (
              <Button
                key={stateValue ?? "idle"}
                size="xs"
                variant={previewFilter === stateValue ? "secondary" : "ghost"}
                aria-pressed={previewFilter === stateValue}
                onClick={() => setFilter(stateValue)}
              >
                {stateLabel}
              </Button>
            ))}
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
            recent={{ capture: () => () => setFilter(null), show: () => setFilter("recent") }}
          />
          {board.clickRailToCollapse !== false && sidebar.workstreamAccentLine !== "hidden" ? (
            <WorkstreamRailToggle
              name="CI & Test Efficiency"
              collapsed={collapsed}
              onToggle={() => setCollapsed((value) => !value)}
            />
          ) : null}
          {!collapsed && showStatus("done")
            ? card("Assess CI performance", "Jones Code · Done")
            : null}
          {!collapsed && showStatus("failed")
            ? card("Run build verification", "Jones Code · Failed")
            : null}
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
    </SidebarAppearanceOverride>
  );
}

export function ThreadBoardAppearanceSettings() {
  const gt = useGT();
  const { appearance, set, patch, reset, saveFailed } = useThreadBoardAppearanceControls();
  const { stored: sidebar } = useSidebarAppearanceStore();
  const [message, setMessage] = useState("");
  const statusIconsTarget = useSettingsSearchTarget<HTMLFieldSetElement>(STATUS_ICONS_ANCHOR);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("thread board appearance settings"),
    onCopy: () => setMessage("Appearance settings copied."),
    onError: () => setMessage("Couldn’t copy appearance settings."),
  });

  return (
    <SettingsSection id="thread-board-appearance" title="Thread board" variant="plain">
      <div className="@container/board space-y-5 rounded-xl border border-border/60 bg-card/40 p-3 sm:p-4">
        <div className="space-y-2">
          <p className="max-w-prose text-xs leading-relaxed text-muted-foreground">
            Changes apply immediately and are saved in this browser profile. Right-click a
            Workstream and choose Change color to set its individual color.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                copyToClipboard(
                  JSON.stringify({ version: 1, board: appearance, sidebar }, null, 2),
                  undefined,
                )
              }
            >
              {isCopied ? "Copied" : "Copy appearance settings"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                reset();
                setMessage("");
              }}
              disabled={Object.keys(appearance).length === 0}
            >
              Reset board settings
            </Button>
          </div>
          <p role="status" className="text-xs text-muted-foreground empty:hidden">
            {saveFailed ? "Couldn’t save appearance settings." : message}
          </p>
        </div>
        <div className="grid items-start gap-5 @min-[48rem]/board:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
          <aside
            className="min-w-0 space-y-2 @min-[48rem]/board:sticky @min-[48rem]/board:top-4 @min-[48rem]/board:col-start-2 @min-[48rem]/board:row-start-1"
            aria-label="Thread board preview"
            role="group"
          >
            <p className="text-xs font-medium text-muted-foreground">Preview</p>
            <ThreadBoardPreview board={appearance} sidebar={sidebar} />
          </aside>
          <div className="@container/controls min-w-0 space-y-6 @min-[48rem]/board:col-start-1 @min-[48rem]/board:row-start-1">
            <fieldset
              id={STATUS_ICONS_ANCHOR}
              ref={statusIconsTarget}
              tabIndex={-1}
              className="min-w-0 border-t border-border pb-1"
            >
              <legend className="pr-2 text-sm font-semibold">
                <T>Status icons</T>
              </legend>
              <div className="pt-3">
                <ThreadStatusIconControls appearance={appearance} onSet={set} />
              </div>
            </fieldset>
            <fieldset className="min-w-0 border-t border-border pb-1">
              <legend className="pr-2 text-sm font-semibold">
                <T>Status filter pills</T>
              </legend>
              <div className="pt-3">
                <StatusPillAppearanceControls
                  appearance={appearance}
                  onSet={set}
                  onPatch={patch}
                  variant="settings"
                  idPrefix="thread-board"
                />
              </div>
            </fieldset>
            <fieldset className="min-w-0 border-t border-border pb-1">
              <legend className="pr-2 text-sm font-semibold">
                <T>Agents pill &amp; Jarvis status</T>
              </legend>
              <div className="pt-3">
                <RunningAgentsPillAppearanceControls
                  appearance={appearance}
                  onSet={set}
                  onPatch={patch}
                  variant="settings"
                  idPrefix="thread-board-agents"
                />
              </div>
            </fieldset>
            {measurementGroups.map(({ title, fields }) => (
              <fieldset key={title} className="min-w-0 border-t border-border pb-1">
                <legend className="pr-2 text-sm font-semibold">{title}</legend>
                <div className="grid gap-x-6 gap-y-4 pt-3 @min-[28rem]/controls:grid-cols-2">
                  {fields.map(([measurement, label, control]) => (
                    <MeasurementControl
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
                      <BackgroundControl
                        field="background"
                        title="Board background"
                        value={appearance.background}
                        onChange={(value) => set("background", value)}
                      />
                      <BackgroundControl
                        field="unassignedBackground"
                        title="Unassigned background"
                        value={appearance.unassignedBackground}
                        onChange={(value) => set("unassignedBackground", value)}
                      />
                    </>
                  ) : null}
                  {title === "Workstream headers and filters" ? (
                    <>
                      <Button
                        size="sm-multiline"
                        variant="outline"
                        aria-pressed={appearance.clickRailToCollapse !== false}
                        onClick={() =>
                          set(
                            "clickRailToCollapse",
                            appearance.clickRailToCollapse === false ? undefined : false,
                          )
                        }
                      >
                        <T>Click the Workstream color bar to collapse or expand</T>
                      </Button>
                      <ChoiceControl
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
                      <ChoiceControl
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
                      <ChoiceControl
                        label={gt`Workstream icon alignment`}
                        value={appearance.headerIconAlign}
                        initial="center"
                        options={[
                          ["center", gt`Center`],
                          ["top", gt`Top`],
                        ]}
                        onChange={(value) => set("headerIconAlign", value)}
                      />
                      <div className="space-y-1.5">
                        <p className="text-sm font-medium">
                          <T>Filter spacing mode</T>
                        </p>
                        <Button
                          size="sm-multiline"
                          variant="outline"
                          aria-describedby="thread-board-filter-spacing-help"
                          aria-pressed={appearance.filterSpacing === "fixed"}
                          onClick={() =>
                            set(
                              "filterSpacing",
                              appearance.filterSpacing === "fixed" ? undefined : "fixed",
                            )
                          }
                        >
                          <T>Keep filter spacing fixed</T>
                        </Button>
                        <p
                          id="thread-board-filter-spacing-help"
                          className="text-xs text-muted-foreground"
                        >
                          <T>
                            Adaptive spacing can tighten to make room for long Workstream names.
                          </T>
                        </p>
                      </div>
                    </>
                  ) : null}
                </div>
              </fieldset>
            ))}
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}
