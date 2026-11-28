import * as Schema from "effect/Schema";
import { RunAttemptId, RunId, TurnItemId } from "../baseSchemas.ts";

export const AuthoredContextHandoff = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1600)),
  sourceRunId: RunId,
  sourceAttemptId: RunAttemptId,
  sourceItemIds: Schema.Array(TurnItemId).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
});
