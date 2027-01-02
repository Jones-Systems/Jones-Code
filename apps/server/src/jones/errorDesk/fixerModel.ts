import type { AutoRoutingFamily } from "@t3tools/contracts/jones/accountRouting";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";

const HELPER = "codex-v3-model-preference";
/** Fixed, so nothing from an incident reaches the command line. */
const ARGUMENTS = [
  "resolve",
  "--runtime",
  "non_omp",
  "--work-kind",
  "implementation",
  "--intensity",
  "intensive",
  "--role",
  "repair",
];
const TIMEOUT = "10 seconds";

const Resolution = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal("model-preference-cli/v1"),
    outcome: Schema.Literal("ok"),
    resolution: Schema.Struct({
      assignments: Schema.Array(
        Schema.Struct({
          seat: Schema.String,
          provider_family: Schema.NullOr(Schema.String),
          model: Schema.NullOr(Schema.String),
          driver_options: Schema.optionalKey(
            Schema.NullOr(
              Schema.Record(Schema.String, Schema.Union([Schema.NonEmptyString, Schema.Boolean])),
            ),
          ),
        }),
      ),
    }),
  }),
);
const decodeResolution = Schema.decodeUnknownEffect(Resolution);

/** The helper's family names, and the provider families Auto can pick an account for. */
const FAMILIES: ReadonlyMap<string, AutoRoutingFamily> = new Map([
  ["claude", "claudeAgent"],
  ["codex", "codex"],
  ["gemini", "antigravity"],
]);

export class FixerModelUnavailable extends Schema.TaggedError<FixerModelUnavailable>()(
  "FixerModelUnavailable",
  {
    reason: Schema.Literals(["failed", "unreadable", "unsupported_family"]),
    family: Schema.NullOr(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "failed":
        return "The saved model mode could not be read, so no fixer was started. Run codex-v3-model-preference status to check it.";
      case "unreadable":
        return "The saved model mode gave an answer this version cannot read, so no fixer was started.";
      case "unsupported_family":
        return `The saved model mode picks ${this.family ?? "no model"}, which Auto cannot choose an account for. No fixer was started.`;
    }
  }
}

const findHelper = Effect.fn("ErrorDesk.findHelper")(function* () {
  const onPath = yield* resolveCommandPath(HELPER);
  if (onPath !== null) return onPath;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const local = path.join(yield* HostProcess.HomeDirectory, ".local", "bin", HELPER);
  return (yield* fs.exists(local).pipe(Effect.orElseSucceed(() => false))) ? local : null;
});

/**
 * The model the saved mode gives a repair right now, or null when this host has no such mode. An
 * installed helper that cannot answer refuses instead of falling back to another model.
 */
export const resolveFixerModel = Effect.fn("ErrorDesk.resolveFixerModel")(function* () {
  const command = yield* findHelper();
  if (command === null) return null;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({ command, args: ARGUMENTS, timeout: TIMEOUT, maxOutputBytes: 256 * 1024 })
    .pipe(
      Effect.mapError(
        (cause) => new FixerModelUnavailable({ reason: "failed", family: null, cause }),
      ),
    );
  if (result.code !== 0)
    return yield* new FixerModelUnavailable({ reason: "failed", family: null });
  const { resolution } = yield* decodeResolution(result.stdout).pipe(
    Effect.mapError(
      (cause) => new FixerModelUnavailable({ reason: "unreadable", family: null, cause }),
    ),
  );
  const primary = resolution.assignments.find((assignment) => assignment.seat === "primary");
  if (primary === undefined)
    return yield* new FixerModelUnavailable({ reason: "unreadable", family: null });
  const family = FAMILIES.get(primary.provider_family ?? "");
  if (family === undefined || primary.model === null || primary.model.trim() === "")
    return yield* new FixerModelUnavailable({
      reason: "unsupported_family",
      family: primary.provider_family,
    });
  const options = Object.entries(primary.driver_options ?? {}).map(([id, value]) => ({
    id,
    value,
  }));
  return {
    family,
    model: primary.model,
    ...(options.length === 0 ? {} : { options }),
  };
});
