import * as Schema from "effect/Schema";
import { IsoDateTime } from "../baseSchemas.ts";

/**
 * Why a queued run is not starting. Servers report `stop`, `restart`, `provider_failure`,
 * `inherited` or `checkout`, and `unrecorded` for a hold whose reason was never saved. A plain
 * string, so a client still reads a result that carries a reason it does not know.
 */
export const QueuedRunHold = Schema.Struct({
  reason: Schema.String,
  heldAt: Schema.NullOr(IsoDateTime),
});
export type QueuedRunHold = typeof QueuedRunHold.Type;
