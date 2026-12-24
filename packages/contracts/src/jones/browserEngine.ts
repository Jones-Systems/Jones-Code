import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Draws this environment's server browser tabs with the Google Chrome installed on it. */
export const ServerBrowserUseInstalledChrome = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(false)),
);
