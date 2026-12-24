import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { projectLocationFlags } from "../../cli/config.ts";
import { withThreadTools } from "../../cli/thread.ts";
import { AgentSettingsEntries } from "../settings/AgentSettingsProtocol.ts";

const isPatch = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const common = {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
  environmentId: Flag.String("environment-id").pipe(Flag.optional),
  projectId: Flag.String("project").pipe(Flag.optional),
};

class SettingsCliInputError extends Schema.TaggedError<SettingsCliInputError>()(
  "SettingsCliInputError",
  {},
) {
  override get message() {
    return "Supply a key and value, or use --patch with a JSON object.";
  }
}

function parseValue(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

function callSettings(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly json: boolean;
    readonly environmentId: Option.Option<string>;
    readonly projectId: Option.Option<string>;
  },
  tool: "t3_settings_read" | "t3_settings_update",
  params: Readonly<Record<string, unknown>>,
) {
  return withThreadTools({ ...flags, clientLabel: "t3 settings cli" }, (tools) =>
    tools
      .call(
        tool,
        {
          ...params,
          environmentId: Option.getOrUndefined(flags.environmentId),
          projectId: Option.getOrUndefined(flags.projectId),
        },
        AgentSettingsEntries,
      )
      .pipe(
        Effect.flatMap((result) =>
          Console.log(flags.json ? JSON.stringify(result) : JSON.stringify(result, null, 2)),
        ),
      ),
  );
}

const keys = Argument.String("key").pipe(Argument.atLeast(1));
const list = Command.make("list", {
  ...common,
  writableOnly: Flag.Boolean("writable-only").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withHandler((flags) =>
    callSettings(flags, "t3_settings_read", { writableOnly: flags.writableOnly }),
  ),
);
const get = Command.make("get", { ...common, keys }).pipe(
  Command.withHandler((flags) => callSettings(flags, "t3_settings_read", { keys: flags.keys })),
);
const set = Command.make("set", {
  ...common,
  values: Argument.String("key-value").pipe(Argument.atMost(2)),
  patch: Flag.String("patch").pipe(Flag.optional),
}).pipe(
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const [key, value] = flags.values;
      if (Option.isSome(flags.patch) && key === undefined) {
        const patch = parseValue(flags.patch.value);
        if (isPatch(patch)) return yield* callSettings(flags, "t3_settings_update", { set: patch });
      }
      if (Option.isNone(flags.patch) && key !== undefined && value !== undefined)
        return yield* callSettings(flags, "t3_settings_update", {
          set: { [key]: parseValue(value) },
        });
      return yield* new SettingsCliInputError();
    }),
  ),
);
const reset = Command.make("reset", { ...common, keys }).pipe(
  Command.withHandler((flags) => callSettings(flags, "t3_settings_update", { reset: flags.keys })),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and update settings on the running server."),
  Command.withSubcommands([list, get, set, reset]),
);
