import { CheckIcon, CopyIcon, InfoIcon, ZapIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, useRef, type ReactNode } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../../components/ui/anchoredCopyToast";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { StatusTone } from "./statusSummary";

const TONE_BADGE: Record<StatusTone, string> = {
  success: "bg-success/10 text-success dark:bg-success/16",
  warning: "bg-warning/12 text-warning dark:bg-warning/16",
  destructive: "bg-destructive/10 text-destructive dark:bg-destructive/16",
  info: "bg-info/10 text-info dark:bg-info/16",
  neutral: "bg-muted text-muted-foreground",
};
const TONE_DOT: Record<StatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  info: "bg-info",
  neutral: "bg-muted-foreground/60",
};

/** A tinted status word. The text carries the meaning; color only reinforces it. */
export function StatusBadge({
  tone,
  children,
  className,
  ...props
}: {
  readonly tone: StatusTone;
  readonly children: ReactNode;
  readonly className?: string;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 py-px text-2xs font-medium leading-4",
        TONE_BADGE[tone],
        className,
      )}
      {...props}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
      {children}
    </span>
  );
}

/** Marks a device that installs by itself once its download is ready, so the choice reads at a glance. */
export function AutoInstallBadge({ className }: { readonly className?: string }) {
  return (
    <span
      data-auto-install-badge=""
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-sm px-1.5 py-px text-2xs font-medium leading-4",
        TONE_BADGE.info,
        className,
      )}
    >
      <ZapIcon aria-hidden className="size-2.5 shrink-0" />
      <T>Auto-install</T>
    </span>
  );
}

/** The standard copy icon button: a copy icon that turns into a check after copying. */
function CopyIconButton({ label, value }: { readonly label: string; readonly value: string }) {
  const gt = useGT();
  const messages = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, messages),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={ref}
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Copy ${{ label }}`}
            data-copied={isCopied || undefined}
            onClick={() => copyToClipboard(value, undefined)}
          />
        }
      >
        {isCopied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
      </TooltipTrigger>
      <TooltipPopup side="top">{isCopied ? gt`Copied` : gt`Copy ${{ label }}`}</TooltipPopup>
    </Tooltip>
  );
}

export interface TechnicalDetail {
  readonly label: string;
  readonly value: string;
  /** Show a copy button. Defaults to true for identifiers and builds. */
  readonly copy?: boolean;
}

/**
 * Technical identifiers kept out of the status line: operation IDs, raw codes, environment IDs
 * and exact builds. Opens on hover, on keyboard activation and on click or tap.
 */
export function TechnicalDetails({
  label,
  details,
  className,
}: {
  /** The accessible trigger name, such as "Technical details for Mini". */
  readonly label: string;
  readonly details: readonly TechnicalDetail[];
  readonly className?: string;
}) {
  if (details.length === 0) return null;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        aria-label={label}
        data-install-technical-trigger
        render={<Button size="icon-micro" variant="ghost-muted" className={className} />}
      >
        <InfoIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="md" padding="compact">
        <dl
          aria-label={label}
          data-install-technical-details
          className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs"
        >
          {details.map((detail) => (
            <TechnicalDetailRow key={detail.label} detail={detail} />
          ))}
        </dl>
      </PopoverPopup>
    </Popover>
  );
}

function TechnicalDetailRow({ detail }: { readonly detail: TechnicalDetail }) {
  return (
    <>
      <dt className="text-muted-foreground">{detail.label}</dt>
      <dd className="m-0 min-w-0 font-mono text-2xs wrap-anywhere text-foreground">
        {detail.value}
      </dd>
      <span className="flex justify-end">
        {detail.copy === false ? null : (
          <CopyIconButton label={detail.label} value={detail.value} />
        )}
      </span>
    </>
  );
}

/**
 * A temporarily unavailable action: the control stays visible and disabled, and one focusable
 * wrapper explains why on hover and keyboard focus. The reason is also exposed as an
 * accessible description that exists while the tooltip is closed.
 */
export function UnavailableAction({
  reason,
  label,
  descriptionId,
  children,
}: {
  readonly reason: string | undefined;
  readonly label: string;
  /** A visible element already stating the reason; otherwise a hidden description is added. */
  readonly descriptionId?: string | undefined;
  readonly children: ReactNode;
}) {
  const id = useId();
  if (reason === undefined) return children;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            role="group"
            aria-label={label}
            aria-disabled="true"
            aria-describedby={descriptionId ?? id}
            data-unavailable-action
            className="inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {children}
        {descriptionId === undefined ? (
          <span id={id} className="sr-only">
            {reason}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup>{reason}</TooltipPopup>
    </Tooltip>
  );
}

export type CalloutTone = "warning" | "destructive" | "neutral";
const CALLOUT_TONE: Record<CalloutTone, string> = {
  warning: "border-warning/25 bg-warning/8",
  destructive: "border-destructive/25 bg-destructive/8",
  neutral: "border-border/60 bg-muted/30",
};

/** A tinted box for why a device needs attention, kept apart from its status and actions. */
export function Callout({
  tone,
  children,
  className,
  ...props
}: {
  readonly tone: CalloutTone;
  readonly children: ReactNode;
  readonly className?: string;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <div
      data-callout={tone}
      className={cn("space-y-1.5 rounded-lg border px-3 py-2.5", CALLOUT_TONE[tone], className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function CopyStatusButton({
  mode,
  size = "xs",
  buildReport,
}: {
  readonly mode: "labeled" | "icon";
  readonly size?: "xs" | "sm";
  readonly buildReport: () => string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "install status",
      unavailableMessage: gt`Clipboard is unavailable while copying install status.`,
      failureMessage: gt`Could not copy install status.`,
    },
    onError: (error) => showAnchoredCopyErrorToast(ref, error, messages),
  });
  const label = isCopied ? gt`Copied` : gt`Copy status`;
  const button = (
    <Button
      ref={ref}
      size={mode === "icon" ? "icon-micro" : size}
      variant={mode === "icon" ? "ghost-muted" : "outline"}
      aria-label={label}
      data-copy-install-status={mode}
      data-copied={isCopied || undefined}
      onClick={() => copyToClipboard(buildReport(), undefined)}
    >
      {isCopied ? <CheckIcon aria-hidden className="text-success" /> : <CopyIcon aria-hidden />}
      {mode === "labeled" ? label : null}
    </Button>
  );
  return mode === "labeled" ? (
    button
  ) : (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}
