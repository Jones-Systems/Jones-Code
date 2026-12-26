import * as Schema from "effect/Schema";

export const THREAD_BOARD_APPEARANCE_KEY = "jones:thread-board-appearance:v1";

export const THREAD_BOARD_MEASUREMENTS = {
  cardScale: { variable: "card-scale", min: 75, max: 125, unit: "%", initial: 93 },
  cardPadding: { variable: "card-padding", min: 2, max: 16, unit: "px", initial: 6 },
  cardGap: { variable: "card-gap", min: 0, max: 16, unit: "px", initial: 4 },
  cardTitleSize: { variable: "card-title-size", min: 10, max: 22, unit: "px", initial: 13 },
  cardTitleWeight: { variable: "card-title-weight", min: 400, max: 800, unit: "", initial: 500 },
  cardMetaSize: { variable: "card-meta-size", min: 9, max: 18, unit: "px", initial: 11 },
  cardBorderWidth: { variable: "card-border-width", min: 0, max: 3, unit: "px", initial: 1 },
  cardBorderOpacity: { variable: "card-border-opacity", min: 0, max: 65, unit: "%", initial: 17 },
  groupBorderWidth: { variable: "group-border-width", min: 0, max: 3, unit: "px", initial: 1 },
  groupBorderOpacity: { variable: "group-border-opacity", min: 0, max: 65, unit: "%", initial: 20 },
  tintOpacity: { variable: "tint-opacity", min: 0, max: 60, unit: "%", initial: 10 },
  tintBrightness: { variable: "tint-brightness", min: 50, max: 150, unit: "%", initial: 100 },
  headerPadding: { variable: "header-padding", min: 0, max: 18, unit: "px", initial: 6 },
  headerPaddingInline: {
    variable: "header-padding-inline",
    min: 2,
    max: 18,
    unit: "px",
    initial: 8,
  },
  headerTitleSize: { variable: "header-title-size", min: 10, max: 22, unit: "px", initial: 14 },
  headerTitleWeight: {
    variable: "header-title-weight",
    min: 400,
    max: 800,
    unit: "",
    initial: 500,
  },
  headerIconSize: { variable: "header-icon-size", min: 14, max: 46, unit: "px", initial: 26 },
  headerWrappedTitleSize: {
    variable: "header-wrapped-title-size",
    min: 10,
    max: 22,
    unit: "px",
    initial: 13,
  },
  headerWrappedPadding: {
    variable: "header-wrapped-padding",
    min: 0,
    max: 18,
    unit: "px",
    initial: 6,
  },
  countSize: { variable: "count-size", min: 8, max: 18, unit: "px", initial: 10 },
  countGap: { variable: "count-gap", min: 0, max: 14, unit: "px", initial: 4 },
  filterSize: { variable: "filter-size", min: 9, max: 18, unit: "px", initial: 12 },
  filterGap: { variable: "filter-gap", min: 0, max: 14, unit: "px", initial: 2 },
  headerGap: { variable: "header-gap", min: 0, max: 16, unit: "px", initial: 3 },
  statusPillHeight: {
    variable: "status-pill-height",
    min: 0,
    max: 36,
    step: 0.5,
    unit: "px",
    initial: 20,
  },
  statusPillFontSize: {
    variable: "status-pill-font-size",
    min: 0,
    max: 26,
    step: 0.5,
    unit: "px",
    initial: 11,
  },
  statusPillDotSize: {
    variable: "status-pill-dot-size",
    min: 0,
    max: 14,
    step: 0.5,
    unit: "px",
    initial: 5,
  },
  statusPillDotGap: {
    variable: "status-pill-dot-gap",
    min: 0,
    max: 12,
    step: 0.5,
    unit: "px",
    initial: 3.5,
  },
  statusPillItemPadding: {
    variable: "status-pill-item-padding",
    min: 0,
    max: 14,
    step: 0.5,
    unit: "px",
    initial: 4,
  },
  statusPillItemGap: {
    variable: "status-pill-item-gap",
    min: 0,
    max: 12,
    step: 0.5,
    unit: "px",
    initial: 2,
  },
  statusPillBgOpacity: {
    variable: "status-pill-bg-opacity",
    min: 0,
    max: 36,
    step: 0.5,
    unit: "%",
    initial: 8,
  },
} as const;

export type ThreadBoardMeasurement = keyof typeof THREAD_BOARD_MEASUREMENTS;
const measurementKeys = Object.keys(THREAD_BOARD_MEASUREMENTS) as ThreadBoardMeasurement[];

const STATUS_PILL_PINNED_STYLES = ["badge", "counts"] as const;
export type StatusPillPinnedStyle = (typeof STATUS_PILL_PINNED_STYLES)[number];

const RUNNING_AGENTS_DEFAULT_STYLES = ["d3", "d1", "d2", "d4"] as const;
export type RunningAgentsDefaultStyle = (typeof RUNNING_AGENTS_DEFAULT_STYLES)[number];

const RUNNING_AGENTS_RECORDING_STYLES = ["solid-red", "mic-morph"] as const;
export type RunningAgentsRecordingStyle = (typeof RUNNING_AGENTS_RECORDING_STYLES)[number];

const THREAD_STATUS_ICON_STYLES = ["outlined", "filled"] as const;
export type ThreadStatusIconStyle = (typeof THREAD_STATUS_ICON_STYLES)[number];
export const DEFAULT_THREAD_STATUS_ICON_STYLE: ThreadStatusIconStyle = "outlined";

export const RUNNING_AGENTS_DARK_BACKING_MIN = 0;
export const RUNNING_AGENTS_DARK_BACKING_MAX = 80;
export const DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE = {
  defaultStyle: "d3" as RunningAgentsDefaultStyle,
  darkBacking: 15,
  recordingStyle: "solid-red" as RunningAgentsRecordingStyle,
} as const;

export const STATUS_PILL_MEASUREMENT_KEYS = [
  "statusPillHeight",
  "statusPillFontSize",
  "statusPillDotSize",
  "statusPillDotGap",
  "statusPillItemPadding",
  "statusPillItemGap",
  "statusPillBgOpacity",
] as const;
export type StatusPillMeasurementKey = (typeof STATUS_PILL_MEASUREMENT_KEYS)[number];

export const STATUS_PILL_PRESETS = {
  xs: {
    statusPillHeight: 18,
    statusPillFontSize: 10,
    statusPillDotSize: 4.5,
    statusPillDotGap: 2.5,
    statusPillItemPadding: 3,
    statusPillItemGap: 1,
    statusPillBgOpacity: 8,
  },
  sm: {
    statusPillHeight: 20,
    statusPillFontSize: 11,
    statusPillDotSize: 5,
    statusPillDotGap: 3.5,
    statusPillItemPadding: 4,
    statusPillItemGap: 2,
    statusPillBgOpacity: 8,
  },
  md: {
    statusPillHeight: 22,
    statusPillFontSize: 11.5,
    statusPillDotSize: 5.5,
    statusPillDotGap: 3.5,
    statusPillItemPadding: 4.5,
    statusPillItemGap: 2,
    statusPillBgOpacity: 8,
  },
  lg: {
    statusPillHeight: 24,
    statusPillFontSize: 12,
    statusPillDotSize: 6,
    statusPillDotGap: 4,
    statusPillItemPadding: 5,
    statusPillItemGap: 2,
    statusPillBgOpacity: 8,
  },
} as const;
export type StatusPillPresetKey = keyof typeof STATUS_PILL_PRESETS;

export function getThreadBoardMeasurementStep(key: ThreadBoardMeasurement): number {
  const spec = THREAD_BOARD_MEASUREMENTS[key];
  return "step" in spec ? spec.step : spec.unit === "" ? 10 : 1;
}

function measurement(key: ThreadBoardMeasurement) {
  const spec = THREAD_BOARD_MEASUREMENTS[key];
  if ("step" in spec && spec.step === 0.5) {
    return Schema.optionalKey(
      Schema.Finite.check(Schema.isBetween({ minimum: spec.min, maximum: spec.max })).check(
        Schema.makeFilter((value) => Number.isInteger(value * 2), {
          expected: "a 0.5 increment",
        }),
      ),
    );
  }
  return Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: spec.min, maximum: spec.max })),
  );
}

export const ThreadBoardColor = Schema.String.check(Schema.isPattern(/^#[\da-f]{6}$/i));

export const ThreadBoardAppearanceSchema = Schema.Struct({
  cardScale: measurement("cardScale"),
  cardPadding: measurement("cardPadding"),
  cardGap: measurement("cardGap"),
  cardTitleSize: measurement("cardTitleSize"),
  cardTitleWeight: measurement("cardTitleWeight"),
  cardMetaSize: measurement("cardMetaSize"),
  cardBorderWidth: measurement("cardBorderWidth"),
  cardBorderOpacity: measurement("cardBorderOpacity"),
  groupBorderWidth: measurement("groupBorderWidth"),
  groupBorderOpacity: measurement("groupBorderOpacity"),
  tintOpacity: measurement("tintOpacity"),
  tintBrightness: measurement("tintBrightness"),
  headerPadding: measurement("headerPadding"),
  headerPaddingInline: measurement("headerPaddingInline"),
  headerTitleSize: measurement("headerTitleSize"),
  headerTitleWeight: measurement("headerTitleWeight"),
  headerIconSize: measurement("headerIconSize"),
  headerWrappedTitleSize: measurement("headerWrappedTitleSize"),
  headerWrappedPadding: measurement("headerWrappedPadding"),
  countSize: measurement("countSize"),
  countGap: measurement("countGap"),
  filterSize: measurement("filterSize"),
  filterGap: measurement("filterGap"),
  headerGap: measurement("headerGap"),
  statusPillHeight: measurement("statusPillHeight"),
  statusPillFontSize: measurement("statusPillFontSize"),
  statusPillDotSize: measurement("statusPillDotSize"),
  statusPillDotGap: measurement("statusPillDotGap"),
  statusPillItemPadding: measurement("statusPillItemPadding"),
  statusPillItemGap: measurement("statusPillItemGap"),
  statusPillBgOpacity: measurement("statusPillBgOpacity"),
  statusPillPinnedStyle: Schema.optionalKey(Schema.Literals(STATUS_PILL_PINNED_STYLES)),
  runningAgentsDefaultStyle: Schema.optionalKey(Schema.Literals(RUNNING_AGENTS_DEFAULT_STYLES)),
  runningAgentsDarkBacking: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({
        minimum: RUNNING_AGENTS_DARK_BACKING_MIN,
        maximum: RUNNING_AGENTS_DARK_BACKING_MAX,
      }),
    ),
  ),
  runningAgentsRecordingStyle: Schema.optionalKey(Schema.Literals(RUNNING_AGENTS_RECORDING_STYLES)),
  statusIconStyle: Schema.optionalKey(Schema.Literals(THREAD_STATUS_ICON_STYLES)),
  headerIconFit: Schema.optionalKey(Schema.Literals(["padded", "tight", "flush"])),
  headerIconAlign: Schema.optionalKey(Schema.Literals(["center", "top"])),
  headerTitleLines: Schema.optionalKey(Schema.Literals(["1", "2", "2-uniform"])),
  clickRailToCollapse: Schema.optionalKey(Schema.Boolean),
  filterSpacing: Schema.optionalKey(Schema.Literals(["adaptive", "fixed"])),
  background: Schema.optionalKey(ThreadBoardColor),
  unassignedBackground: Schema.optionalKey(ThreadBoardColor),
});

export type ThreadBoardAppearance = typeof ThreadBoardAppearanceSchema.Type;
export type ThreadBoardColorKey = "background" | "unassignedBackground";
export const StoredThreadBoardAppearance = Schema.NullOr(ThreadBoardAppearanceSchema);
const decode = Schema.decodeSync(ThreadBoardAppearanceSchema);

export function resolveThreadStatusIconStyle(board: ThreadBoardAppearance): ThreadStatusIconStyle {
  return board.statusIconStyle ?? DEFAULT_THREAD_STATUS_ICON_STYLE;
}

export interface ResolvedStatusPillAppearance {
  height: number;
  innerHeight: number;
  fontSize: number;
  pinIconSize: number;
  dotSize: number;
  dotGap: number;
  itemPadding: number;
  outerPadding: number;
  itemGap: number;
  bgOpacity: number;
  hasExplicitBgOpacity: boolean;
  pinnedStyle: StatusPillPinnedStyle;
}

export function resolveStatusPillAppearance(
  board: ThreadBoardAppearance,
): ResolvedStatusPillAppearance {
  const height = board.statusPillHeight ?? THREAD_BOARD_MEASUREMENTS.statusPillHeight.initial;
  const fontSize =
    board.statusPillFontSize ??
    board.filterSize ??
    THREAD_BOARD_MEASUREMENTS.statusPillFontSize.initial;
  const dotSize = board.statusPillDotSize ?? THREAD_BOARD_MEASUREMENTS.statusPillDotSize.initial;
  const dotGap = board.statusPillDotGap ?? THREAD_BOARD_MEASUREMENTS.statusPillDotGap.initial;
  const itemPadding =
    board.statusPillItemPadding ?? THREAD_BOARD_MEASUREMENTS.statusPillItemPadding.initial;
  const itemGap =
    board.statusPillItemGap ??
    board.filterGap ??
    THREAD_BOARD_MEASUREMENTS.statusPillItemGap.initial;
  const hasExplicitBgOpacity = board.statusPillBgOpacity !== undefined;
  const bgOpacity =
    board.statusPillBgOpacity ?? THREAD_BOARD_MEASUREMENTS.statusPillBgOpacity.initial;
  const outerPadding = itemPadding <= 0 ? 0 : Math.min(8, Math.round(itemPadding * 0.75 * 2) / 2);
  return {
    height,
    innerHeight: Math.max(0, height - 4),
    fontSize,
    pinIconSize: Math.max(0, Math.round(fontSize * 0.96 * 10) / 10),
    dotSize,
    dotGap,
    itemPadding,
    outerPadding,
    itemGap,
    bgOpacity,
    hasExplicitBgOpacity,
    pinnedStyle: board.statusPillPinnedStyle ?? "badge",
  };
}

export interface ResolvedRunningAgentsPillAppearance {
  readonly defaultStyle: RunningAgentsDefaultStyle;
  readonly darkBacking: number;
  readonly recordingStyle: RunningAgentsRecordingStyle;
}

export function resolveRunningAgentsPillAppearance(
  board: ThreadBoardAppearance,
): ResolvedRunningAgentsPillAppearance {
  return {
    defaultStyle:
      board.runningAgentsDefaultStyle ?? DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.defaultStyle,
    darkBacking:
      board.runningAgentsDarkBacking ?? DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.darkBacking,
    recordingStyle:
      board.runningAgentsRecordingStyle ?? DEFAULT_RUNNING_AGENTS_PILL_APPEARANCE.recordingStyle,
  };
}

export function matchingStatusPillPreset(board: ThreadBoardAppearance): StatusPillPresetKey | null {
  const resolved = resolveStatusPillAppearance(board);
  for (const [presetKey, v] of Object.entries(STATUS_PILL_PRESETS) as Array<
    [StatusPillPresetKey, (typeof STATUS_PILL_PRESETS)[StatusPillPresetKey]]
  >) {
    if (
      resolved.height === v.statusPillHeight &&
      resolved.fontSize === v.statusPillFontSize &&
      resolved.dotSize === v.statusPillDotSize &&
      resolved.dotGap === v.statusPillDotGap &&
      resolved.itemPadding === v.statusPillItemPadding &&
      resolved.itemGap === v.statusPillItemGap &&
      resolved.bgOpacity === v.statusPillBgOpacity
    ) {
      return presetKey;
    }
  }
  return null;
}

export function copyThreadBoardCardVariables(source: HTMLElement | null, target: HTMLElement) {
  for (const key of measurementKeys) {
    const { variable, unit, min, max } = THREAD_BOARD_MEASUREMENTS[key];
    if (!variable.startsWith("card-")) continue;
    const name = `--jones-board-${variable}`;
    const value = source?.style.getPropertyValue(name).trim() ?? "";
    const number = Number.parseFloat(value);
    const amount = key === "cardScale" ? Math.round(number * 100) : number;
    if (
      Number.isInteger(amount) &&
      amount >= min &&
      amount <= max &&
      value === `${number}${key === "cardScale" ? "" : unit}`
    ) {
      target.style.setProperty(name, value);
    } else {
      target.style.removeProperty(name);
    }
  }
}

export function threadBoardAppearanceScope(value: ThreadBoardAppearance) {
  const variables: Record<string, string> = {};
  for (const key of measurementKeys) {
    const amount = value[key];
    if (amount === undefined) continue;
    const { variable, unit } = THREAD_BOARD_MEASUREMENTS[key];
    variables[`--jones-board-${variable}`] =
      key === "cardScale" ? String(amount / 100) : `${amount}${unit}`;
  }
  if (value.background) variables["--jones-board-background"] = value.background;
  if (value.unassignedBackground) {
    variables["--jones-board-unassigned-background"] = value.unassignedBackground;
  }
  return {
    attributes: {
      "data-jones-board-filter-spacing": value.filterSpacing ?? "adaptive",
      "data-jones-board-header-icon-fit": value.headerIconFit ?? "tight",
      "data-jones-board-header-icon-align": value.headerIconAlign ?? "center",
      "data-jones-board-header-title-lines": value.headerTitleLines ?? "1",
      "data-jones-board-status-pill-pinned-style": value.statusPillPinnedStyle ?? "badge",
    },
    variables,
  };
}

export function setThreadBoardAppearanceField<Key extends keyof ThreadBoardAppearance>(
  current: ThreadBoardAppearance | null,
  key: Key,
  value: ThreadBoardAppearance[Key],
): ThreadBoardAppearance | null {
  const next = { ...current };
  if (value === undefined) delete next[key];
  else Object.assign(next, { [key]: value });
  return Object.keys(next).length > 0 ? decode(next) : null;
}

export function setThreadBoardAppearanceFields(
  current: ThreadBoardAppearance | null,
  patch: Partial<{
    [Key in keyof ThreadBoardAppearance]: ThreadBoardAppearance[Key] | undefined;
  }>,
): ThreadBoardAppearance | null {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length > 0 ? decode(next as ThreadBoardAppearance) : null;
}
