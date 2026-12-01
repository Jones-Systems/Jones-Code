import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

export const ActiveThreadExpectedPosition = Schema.Union([
  Schema.Struct({ orderKey: TrimmedNonEmptyString }),
  Schema.Struct({ orderKey: Schema.Null, anchorEpochMs: Schema.Int }),
]);
export type ActiveThreadExpectedPosition = typeof ActiveThreadExpectedPosition.Type;
