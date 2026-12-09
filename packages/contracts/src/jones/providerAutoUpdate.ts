import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AutoUpdateProviders = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(true)),
);
