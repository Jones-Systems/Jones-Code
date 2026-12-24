import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useQuietThreadProjection } from "../../state/entities";

// A link through a peer may have no local shell. The sending thread still knows its own tasks.
export function useIsRemoteChild(parent: ScopedThreadRef | null, target: ScopedThreadRef) {
  const source = useQuietThreadProjection(parent);
  return (
    source?.projection.subagents.some(
      ({ remoteChild }) =>
        remoteChild?.environmentId === target.environmentId &&
        remoteChild.threadId === target.threadId,
    ) ?? false
  );
}

export function SubagentTag() {
  const gt = useGT();
  return (
    <span
      aria-hidden="true"
      className="shrink-0 select-none rounded-sm bg-foreground/10 px-1 py-px text-2xs font-semibold uppercase leading-none tracking-wide text-foreground/70"
    >
      {gt`sub`}
    </span>
  );
}
