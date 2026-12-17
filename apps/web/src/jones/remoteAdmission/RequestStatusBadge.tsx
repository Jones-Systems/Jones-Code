import type { ReactNode } from "react";
import type { RequestTone } from "./requestTone";

const toneClass: Record<RequestTone, { pill: string; dot: string }> = {
  attention: { pill: "bg-info/8 text-info-foreground dark:bg-info/16", dot: "bg-info" },
  warning: {
    pill: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
    dot: "bg-warning",
  },
  error: {
    pill: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
    dot: "bg-destructive",
  },
  success: {
    pill: "bg-success/8 text-success-foreground dark:bg-success/16",
    dot: "bg-success",
  },
  neutral: { pill: "bg-muted text-muted-foreground", dot: "bg-muted-foreground/60" },
};

/** A wrapping status pill. The label carries the meaning; color only reinforces it. */
export function RequestStatusBadge({
  tone,
  children,
}: {
  readonly tone: RequestTone;
  readonly children: ReactNode;
}) {
  const style = toneClass[tone];
  return (
    <span
      data-request-tone={tone}
      className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs/4 font-medium wrap-anywhere ${style.pill}`}
    >
      <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${style.dot}`} />
      <span className="min-w-0">{children}</span>
    </span>
  );
}
