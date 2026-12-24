import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

/**
 * How the sidebar moves a thread within or between Workstreams. The sidebar owns the order keys,
 * filters and guards that make a move safe, so a Workstream list shown elsewhere places threads
 * through it instead of planning its own writes.
 */
interface WorkstreamThreadPlacement {
  readonly canMove: (thread: EnvironmentThreadShell) => boolean;
  /** Whether `thread` can take a saved place beside `neighbor`; a pin only sorts among pins. */
  readonly canPosition: (
    thread: EnvironmentThreadShell,
    neighbor: EnvironmentThreadShell,
  ) => boolean;
  /** Assigns the thread if it changes Workstream, then puts it beside an active neighbor, if any. */
  readonly place: (
    thread: EnvironmentThreadShell,
    workstreamId: string | null,
    neighbor: EnvironmentThreadShell | null,
    after: boolean,
  ) => Promise<boolean>;
  readonly reorderPinned: (
    thread: EnvironmentThreadShell,
    workstreamId: string | null,
    neighbor: EnvironmentThreadShell,
    after: boolean,
  ) => Promise<boolean>;
}

let current: WorkstreamThreadPlacement | null = null;

export function registerWorkstreamThreadPlacement(placement: WorkstreamThreadPlacement) {
  current = placement;
  return () => {
    if (current === placement) current = null;
  };
}

/** The mounted sidebar's placement, or `null` while no sidebar is mounted. */
export function readWorkstreamThreadPlacement(): WorkstreamThreadPlacement | null {
  return current;
}
