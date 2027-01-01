import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { T } from "gt-react";
import { LockIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { usePrivateSignIn } from "./usePrivateSignIn";

/** Shows that agents are shut out of a tab, and the one button that lets them back in. */
export function PrivateSignInBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: PreviewSessionSnapshot | null;
  readonly canEnd?: boolean;
  readonly className?: string;
}) {
  const control = usePrivateSignIn(props.threadRef, props.snapshot);
  if (!control?.active || (props.canEnd === false && !control.warning)) return null;
  return (
    <div
      data-private-sign-in
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-info/10 px-2 py-1.5",
        props.className,
      )}
    >
      <LockIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
      <p role="status" className="min-w-0 flex-1 basis-40 text-xs">
        {control.warning ?? (
          <>
            <span className="font-medium">
              <T>Private sign-in.</T>
            </span>{" "}
            <span className="text-muted-foreground">
              <T>Agents can't see or use this tab until you end it.</T>
            </span>
          </>
        )}
      </p>
      <Button size="xs" disabled={control.busy} onClick={() => control.set(false)}>
        <T>End private sign-in</T>
      </Button>
    </div>
  );
}
