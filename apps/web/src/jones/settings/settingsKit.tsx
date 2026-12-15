/**
 * Jones settings parts in the upstream settings grammar (`settingsLayout`, `SettingsGroup`):
 * one grouped surface per section, `border-border/50` hairlines, `px-3 sm:px-4` insets and
 * disclosures instead of nested cards, so Jones sections read like the sections around them.
 */
import { ChevronRightIcon } from "lucide-react";
import { type CSSProperties, type ComponentPropsWithoutRef, type ReactNode, useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { cn } from "../../lib/utils";

/** Text inset of a row inside a {@link SettingsDisclosure}, aligned with the title after the chevron. */
const DISCLOSURE_INSET_CLASSNAME = "ps-9 sm:ps-10";

/**
 * A fold inside a settings group, for a policy area or per-item details that would otherwise
 * crowd the section. It sits among the group's rows, so the group's divider separates it; its
 * panel rows are divided the same way. Closed by default, like `FoldedSettingsSection`.
 */
export function SettingsDisclosure({
  title,
  summary,
  description,
  control,
  defaultOpen = false,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<"div">, "title" | "children"> & {
  readonly title: ReactNode;
  /** A short state line beside the title, such as "1 of 2 allowed". */
  readonly summary?: ReactNode;
  readonly description?: ReactNode;
  /** A control that acts without opening the fold, such as a header action. */
  readonly control?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      render={<div {...props} data-slot="settings-disclosure" className={className} />}
    >
      <div className="flex items-center gap-x-4 px-3 sm:px-4">
        <CollapsibleTrigger className="group/disclosure flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/disclosure:rotate-90 motion-reduce:transition-none"
          />
          <span className="shrink-0 text-sm font-medium text-foreground">{title}</span>
          {summary ? (
            <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>
          ) : null}
        </CollapsibleTrigger>
        {control ? <div className="flex shrink-0 items-center gap-2 py-1.5">{control}</div> : null}
      </div>
      {description ? (
        <p
          className={cn(
            "-mt-1.5 max-w-2xl pe-3 pb-3 text-pretty text-xs leading-normal text-muted-foreground sm:pe-4",
            DISCLOSURE_INSET_CLASSNAME,
          )}
        >
          {description}
        </p>
      ) : null}
      <CollapsiblePanel>
        <div className="border-t border-border/50 *:not-first:border-t *:not-first:border-border/50">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/**
 * One item inside a {@link SettingsDisclosure} or {@link SettingsBleedList}: a peer, route,
 * branch or option. Mirrors `SettingsRow`'s responsive title/control grid one level down: a
 * regular-weight title, muted description and metadata, and the control at the end.
 */
export function SettingsItemRow({
  title,
  description,
  meta,
  control,
  inset = false,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  /** Secondary facts under the description, such as sync time or sizes. */
  readonly meta?: ReactNode;
  readonly control?: ReactNode;
  /** Align with a disclosure's title rather than its chevron. */
  readonly inset?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div
      {...props}
      data-slot="settings-item-row"
      className={cn(
        "@container/settings-item py-2.5 pe-3 sm:pe-4",
        inset ? DISCLOSURE_INSET_CLASSNAME : "ps-3 sm:ps-4",
        className,
      )}
    >
      <div className="flex flex-col gap-2 @min-[28rem]/settings-item:flex-row @min-[28rem]/settings-item:items-center @min-[28rem]/settings-item:justify-between @min-[28rem]/settings-item:gap-6">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground">
            {title}
          </div>
          {description ? (
            <div className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
              {description}
            </div>
          ) : null}
          {meta ? <div className="text-xs text-muted-foreground">{meta}</div> : null}
        </div>
        {control ? (
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 @min-[28rem]/settings-item:justify-end">
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/**
 * Items listed under a `SettingsRow`'s header, divided edge to edge like the group's own rows
 * instead of boxed in a card. Use it as the last child of a row.
 */
export function SettingsBleedList({
  children,
  className,
  ...props
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "-mx-3 mt-3 -mb-1 border-t border-border/50 *:not-first:border-t *:not-first:border-border/50 sm:-mx-4",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** A muted inline fold inside a row, for a short list such as excluded projects. */
export function SettingsInlineDisclosure({
  label,
  children,
  flush = false,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
  /** Drop the top spacing, for a fold that is the first line of a row's status. */
  readonly flush?: boolean;
}) {
  return (
    <Collapsible render={<div className={flush ? undefined : "pt-1.5"} />}>
      <CollapsibleTrigger className="group/inline inline-flex min-h-6 items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/inline:rotate-90 motion-reduce:transition-none"
        />
        {label}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="ps-4.5 pt-1.5 pb-0.5">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** Inline text for a failed save or load, placed in a row's status or item slot. */
export function SettingsErrorText({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return children === null || children === undefined || children === "" ? null : (
    <p role="alert" className={cn("text-xs text-destructive", className)}>
      {children}
    </p>
  );
}

/**
 * The Appearance slider treatment (`AppearanceSettingsPanel`): a value chip beside a
 * `.settings-slider` range input whose fill tracks the value.
 */
export function SettingsSlider({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  display,
  valueText,
  disabled,
  className,
  onChange,
}: {
  readonly id?: string;
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  /** Text in the value chip; defaults to the number. */
  readonly display?: ReactNode;
  readonly valueText?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly onChange: (value: number) => void;
}) {
  const ratio = max === min ? 0 : (Math.min(Math.max(value, min), max) - min) / (max - min);
  const style = {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
  return (
    <div className={cn("flex w-full items-center gap-3 sm:w-52", className)}>
      <output
        className="min-w-12 shrink-0 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium whitespace-nowrap tabular-nums text-foreground"
        {...(id ? { htmlFor: id } : {})}
      >
        {display ?? value}
      </output>
      <input
        {...(id ? { id } : {})}
        aria-label={label}
        {...(valueText ? { "aria-valuetext": valueText } : {})}
        className="settings-slider min-w-0 flex-1"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        style={style}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next)) onChange(next);
        }}
      />
    </div>
  );
}

/** A single choice among a few short options, drawn as the shared segmented toggle group. */
export function SettingsSegmented<Value extends string>({
  label,
  value,
  options,
  disabled,
  className,
  onChange,
  ...props
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: ReadonlyArray<readonly [Value, ReactNode]>;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly onChange: (value: Value) => void;
  readonly "aria-describedby"?: string;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      {...(props["aria-describedby"] ? { "aria-describedby": props["aria-describedby"] } : {})}
      value={[value]}
      disabled={disabled}
      className={cn("max-w-full flex-wrap", className)}
      onValueChange={(values) => {
        const next = options.find(([option]) => option === values[0])?.[0];
        if (next !== undefined && next !== value) onChange(next);
      }}
    >
      {options.map(([option, optionLabel]) => (
        <Toggle key={option} value={option}>
          {optionLabel}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** The shared `Select` at settings density, for a short list of labelled options. */
export function SettingsSelect<Value extends string>({
  label,
  value,
  options,
  placeholder,
  disabled,
  className,
  align = "end",
  onChange,
}: {
  readonly label: string;
  /** `null` shows the placeholder. */
  readonly value: Value | null;
  readonly options: ReadonlyArray<readonly [Value, ReactNode]>;
  readonly placeholder?: ReactNode;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly align?: "start" | "center" | "end";
  readonly onChange: (value: Value) => void;
}) {
  const selected = options.find(([option]) => option === value);
  return (
    <Select<Value>
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} className={cn("w-full sm:w-auto", className)}>
        <SelectValue>
          {selected ? (
            selected[1]
          ) : (
            <span className="text-muted-foreground">{placeholder ?? null}</span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align={align} alignItemWithTrigger={false}>
        {options.map(([option, optionLabel]) => (
          <SelectItem key={option} value={option}>
            {optionLabel}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
