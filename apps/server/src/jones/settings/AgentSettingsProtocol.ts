import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const AgentSettingsEntries = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  entries: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      access: Schema.Literals(["read_write", "read_only"]),
      projectScopable: Schema.Boolean,
      value: Schema.Unknown,
      state: Schema.Literals(["default", "overridden", "inherited"]),
    }),
  ),
});
