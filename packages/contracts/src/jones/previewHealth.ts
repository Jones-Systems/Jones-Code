import * as Schema from "effect/Schema";

/** Absent on older hosts. A missing tab has no page health to report. */
export const previewHealthFields = {
  health: Schema.optional(
    Schema.Literals([
      "ok",
      "loading",
      "stalled",
      "crashed",
      "dialogPending",
      "humanControl",
      "privateSignIn",
      "browserUnavailable",
    ]),
  ),
  goneReason: Schema.optional(
    Schema.Literals(["closed", "browserExited", "serverRestarted", "unknown"]),
  ),
  /** Only the operation that recovered the page reports a reload. */
  reloaded: Schema.optional(Schema.Boolean),
};
