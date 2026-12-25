import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * The account initials on a provider logo's corner. M Jones chose this small badge over
 * upstream's larger tab (#35777, #57299, #57307), so keep it when a sync changes that tab.
 * It overlays the logo and takes no room of its own. The accent variables come from
 * `ProviderInstanceIcon`.
 */
export function AccountInitialsBadge(props: {
  children: ReactNode;
  accented: boolean;
  compact: boolean;
  borderColor: string;
  className?: string | undefined;
}) {
  return (
    <span
      className={cn(
        "pointer-events-none absolute right-0 bottom-0 z-10 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border px-0.5 text-4xs font-semibold leading-none shadow-sm",
        props.accented
          ? "bg-(--provider-accent) text-(--provider-accent-foreground)"
          : "bg-card text-muted-foreground",
        props.compact && "right-[-0.1875rem] bottom-[-0.1875rem] h-3 min-w-3 text-5xs",
        props.className,
      )}
      style={{ borderColor: props.borderColor }}
      aria-hidden
    >
      {props.children}
    </span>
  );
}
