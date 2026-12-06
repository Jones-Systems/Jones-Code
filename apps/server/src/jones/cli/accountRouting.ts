import {
  AccountRoutingPhase,
  AccountRoutingPreview,
  AccountRoutingStatus,
  AutoRoutingFamily,
  type AccountRoutingUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { projectLocationFlags } from "../../cli/config.ts";
import {
  ThreadUsageError,
  printJson,
  reportThreadErrors,
  resolveProject,
  withThreadTools,
} from "../../cli/thread.ts";

const familyFlags = {
  ...projectLocationFlags,
  family: Argument.Literals("family", AutoRoutingFamily.literals),
};

const updateFlags = {
  ...familyFlags,
  expectedRevision: Flag.Int("expected-revision").pipe(
    Flag.withDescription("Current policy revision from routing status."),
  ),
};

const aliasFlags = {
  ...updateFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project ID or path to probe accounts from."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(Flag.optional),
};

const ruleFlags = {
  ...aliasFlags,
  label: Flag.String("label").pipe(Flag.withDefault("Account burn-down")),
  expiresAt: Flag.String("expires-at").pipe(Flag.optional),
  onComplete: Flag.Literals("on-complete", ["baseline", "hold"]).pipe(Flag.withDefault("baseline")),
};

const send = Effect.fn("cli.routing.update")(function* (
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly family: AutoRoutingFamily;
    readonly expectedRevision: number;
    readonly project?: Option.Option<string>;
    readonly model?: Option.Option<string>;
  },
  action: Effect.Effect<AccountRoutingUpdateInput["action"], Schema.SchemaError>,
) {
  const selectedAction = yield* action;
  const project = Option.getOrUndefined(flags.project ?? Option.none());
  const model = Option.getOrUndefined(flags.model ?? Option.none());
  if ((project === undefined) !== (model === undefined))
    return yield* new ThreadUsageError({ detail: "--project and --model go together." });
  return yield* withThreadTools(
    { ...flags, json: true, clientLabel: "t3 routing cli" },
    Effect.fnUntraced(function* (tools) {
      const context =
        project === undefined || model === undefined
          ? undefined
          : {
              projectId: (yield* resolveProject(tools, project)).id,
              model,
            };
      const result = yield* tools.call(
        "t3_account_routing_update",
        {
          family: flags.family,
          expectedRevision: flags.expectedRevision,
          action: selectedAction,
          ...(context === undefined ? {} : { context }),
        },
        AccountRoutingStatus,
      );
      yield* printJson(result);
    }),
  );
}, reportThreadErrors);

const status = Command.make("status", familyFlags).pipe(
  Command.withDescription("Read the current routing policy and progress."),
  Command.withHandler((flags) =>
    withThreadTools({ ...flags, json: true }, (tools) =>
      tools
        .call("t3_account_routing_read", { family: flags.family }, AccountRoutingStatus)
        .pipe(Effect.flatMap(printJson)),
    ).pipe(reportThreadErrors),
  ),
);

const expiry = (value: Option.Option<string>) =>
  Option.isSome(value) ? { expiresAt: value.value } : {};

const burn = Command.make("burn", {
  ...ruleFlags,
  account: Argument.String("account"),
}).pipe(
  Command.withDescription(
    "Route fresh Auto launches to one account until its weekly window hits zero.",
  ),
  Command.withHandler((flags) =>
    send(
      flags,
      Effect.succeed({
        type: "burn",
        account: flags.account,
        label: flags.label,
        onComplete: flags.onComplete,
        ...expiry(flags.expiresAt),
      }),
    ),
  ),
);

const decodePhases = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(AccountRoutingPhase)),
);
const phases = Command.make("phases", {
  ...ruleFlags,
  phases: Argument.String("phases-json"),
}).pipe(
  Command.withDescription("Replace the active burn-down rule with a JSON array of ordered phases."),
  Command.withHandler((flags) =>
    send(
      flags,
      decodePhases(flags.phases).pipe(
        Effect.map((phases) => ({
          type: "phases",
          label: flags.label,
          onComplete: flags.onComplete,
          phases,
          ...expiry(flags.expiresAt),
        })),
      ),
    ),
  ),
);

const exclude = Command.make("exclude", {
  ...aliasFlags,
  accounts: Argument.String("account").pipe(Argument.variadic({ min: 0 })),
}).pipe(
  Command.withDescription("Replace the family exclusion list. Pass zero accounts to clear it."),
  Command.withHandler((flags) =>
    send(flags, Effect.succeed({ type: "exclude", accounts: flags.accounts })),
  ),
);

const off = Command.make("off", updateFlags).pipe(
  Command.withDescription("Disable the family's routing rules."),
  Command.withHandler((flags) => send(flags, Effect.succeed({ type: "off" }))),
);

const rearm = Command.make("rearm", { ...updateFlags, ruleId: Argument.String("rule-id") }).pipe(
  Command.withDescription("Clear recorded phase progress for a rule."),
  Command.withHandler((flags) =>
    send(flags, Effect.succeed({ type: "rearm", ruleId: flags.ruleId })),
  ),
);

const preview = Command.make("preview", {
  ...familyFlags,
  project: Argument.String("project"),
  model: Argument.String("model"),
}).pipe(
  Command.withDescription("Preview account eligibility for a project and model."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, json: true },
      Effect.fnUntraced(function* (tools) {
        const project = yield* resolveProject(tools, flags.project);
        yield* printJson(
          yield* tools.call(
            "t3_account_routing_preview",
            {
              family: flags.family,
              projectId: project.id,
              model: flags.model,
            },
            AccountRoutingPreview,
          ),
        );
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const routingCommand = Command.make("routing").pipe(
  Command.withDescription(
    "Read, preview and update the running server's account routing policies.",
  ),
  Command.withSubcommands([status, burn, phases, exclude, off, rearm, preview]),
);
