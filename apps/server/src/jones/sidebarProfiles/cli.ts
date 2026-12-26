import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "../../cli/config.ts";
import { jsonFlag, printJson, reportThreadErrors, withThreadTools } from "../../cli/thread.ts";
import * as Profiles from "./commands.ts";

const common = {
  ...projectLocationFlags,
  json: jsonFlag,
  environmentId: Flag.String("environment-id").pipe(Flag.optional),
};
const guarded = {
  ...common,
  expectedSequence: Flag.Int("expected-sequence").pipe(
    Flag.optional,
    Flag.withDescription("Require this sequence from profile list. Defaults to a fresh read."),
  ),
};
const id = Argument.String("id");
const members = {
  ...guarded,
  workstreamIds: Flag.String("workstream").pipe(
    Flag.atLeast(0),
    Flag.withDescription("Workstream ID. Repeat for multiple Workstreams."),
  ),
  threadIds: Flag.String("thread").pipe(
    Flag.atLeast(0),
    Flag.withDescription("Loose thread ID. Repeat for multiple threads."),
  ),
};

type Flags = {
  readonly baseDir: Option.Option<string>;
  readonly json: boolean;
  readonly environmentId: Option.Option<string>;
  readonly expectedSequence?: Option.Option<number>;
};

const run = (
  flags: Flags,
  tool: "t3_profiles_list" | "t3_profile_create" | "t3_profile_update" | "t3_profile_members_set",
  args: Readonly<Record<string, unknown>> = {},
) =>
  withThreadTools(flags, (tools) =>
    Effect.gen(function* () {
      const target = { environmentId: Option.getOrUndefined(flags.environmentId) };
      const list = tools.call("t3_profiles_list", target, Profiles.List);
      const output = (value: unknown) =>
        flags.json ? printJson(value) : Console.log(JSON.stringify(value, null, 2));
      if (tool === "t3_profiles_list") return yield* output(yield* list);
      const guard =
        tool === "t3_profile_create"
          ? {}
          : {
              expectedSequence:
                flags.expectedSequence && Option.isSome(flags.expectedSequence)
                  ? flags.expectedSequence.value
                  : (yield* list).sequence,
            };
      const result = yield* tools.call(tool, { ...target, ...guard, ...args }, Profiles.Receipt);
      return yield* output(result);
    }),
  ).pipe(reportThreadErrors);

const color = (value: string) => (value === "none" ? null : value.toUpperCase());

export const profileCommand = Command.make("profile").pipe(
  Command.withDescription("Manage sidebar profiles on this or a linked server."),
  Command.withSubcommands([
    Command.make("list", common).pipe(
      Command.withDescription("List profiles, their Workstreams and their loose threads."),
      Command.withHandler((flags) => run(flags, "t3_profiles_list")),
    ),
    Command.make("create", {
      ...common,
      name: Argument.String("name"),
      id: Flag.String("id"),
      color: Flag.String("color").pipe(Flag.optional),
    }).pipe(
      Command.withDescription("Create a profile. Reuse the same --id and settings when retrying."),
      Command.withHandler((flags) =>
        run(flags, "t3_profile_create", {
          id: flags.id,
          name: flags.name.trim(),
          ...(Option.isSome(flags.color) ? { color: color(flags.color.value) } : {}),
        }),
      ),
    ),
    Command.make("rename", { ...guarded, id, name: Argument.String("name") }).pipe(
      Command.withHandler((flags) =>
        run(flags, "t3_profile_update", { id: flags.id, name: flags.name.trim() }),
      ),
    ),
    Command.make("recolor", { ...guarded, id, color: Argument.String("color") }).pipe(
      Command.withDescription("Set a '#RRGGBB' color or use none for Automatic."),
      Command.withHandler((flags) =>
        run(flags, "t3_profile_update", { id: flags.id, color: color(flags.color) }),
      ),
    ),
    Command.make("reorder", { ...guarded, id, position: Argument.Int("position") }).pipe(
      Command.withDescription("Move a profile to a position starting at 1."),
      Command.withHandler((flags) =>
        run(flags, "t3_profile_update", { id: flags.id, position: flags.position }),
      ),
    ),
    Command.make("delete", { ...guarded, id }).pipe(
      Command.withDescription("Permanently delete a profile and keep its work."),
      Command.withHandler((flags) =>
        run(flags, "t3_profile_update", { id: flags.id, delete: true }),
      ),
    ),
    Command.make("assign", { ...members, id }).pipe(
      Command.withHandler((flags) =>
        run(flags, "t3_profile_members_set", {
          profileId: flags.id,
          workstreamIds: flags.workstreamIds,
          threadIds: flags.threadIds,
        }),
      ),
    ),
    Command.make("unassign", members).pipe(
      Command.withHandler((flags) =>
        run(flags, "t3_profile_members_set", {
          profileId: null,
          workstreamIds: flags.workstreamIds,
          threadIds: flags.threadIds,
        }),
      ),
    ),
  ]),
);
