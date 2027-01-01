import * as Schema from "effect/Schema";
import { IsoDateTime } from "../baseSchemas.ts";

/**
 * Why a queued run is not starting. Servers report `stop`, `restart`, `provider_failure`,
 * `inherited` or `checkout`, a start hold (see `parseStartHold`), and `unrecorded` for a hold whose
 * reason was never saved. A plain string, so a client still reads a result that carries a reason it
 * does not know.
 */
export const QueuedRunHold = Schema.Struct({
  reason: Schema.String,
  heldAt: Schema.NullOr(IsoDateTime),
});
export type QueuedRunHold = typeof QueuedRunHold.Type;

/** What refused a start before anything reached its agent. */
export const START_BLOCKERS = [
  "restart",
  "writer",
  "background",
  "subagents",
  "exit",
  "shared_folder",
  "control",
  "continuity",
  "goal",
] as const;
export type StartBlocker = (typeof START_BLOCKERS)[number];
/** `start_wait` starts by itself once the blocker clears; `start_held` needs Resume. */
export type StartHoldReason = `${"start_wait" | "start_held"}:${StartBlocker}`;

export function parseStartHold(
  reason: string | undefined,
): { readonly blocker: StartBlocker; readonly waits: boolean } | undefined {
  const [state, name] = reason?.split(":") ?? [];
  const blocker = START_BLOCKERS.find((candidate) => candidate === name);
  return blocker !== undefined && (state === "start_wait" || state === "start_held")
    ? { blocker, waits: state === "start_wait" }
    : undefined;
}
