import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ModelSelection } from "../modelSelection.ts";

/** Model, effort and other options for every new Dispatcher. Null copies the previous Dispatcher. */
export const DispatcherDefaultModelSelection = Schema.NullOr(ModelSelection).pipe(
  Schema.withDecodingDefault(Effect.succeed(null)),
);
