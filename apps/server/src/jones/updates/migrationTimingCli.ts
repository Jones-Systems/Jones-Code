import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { projectLocationFlags } from "../../cli/config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import * as Timing from "./migrationTiming.ts";

class TimingHistoryUnavailable extends Schema.TaggedError<TimingHistoryUnavailable>()(
  "TimingHistoryUnavailable",
  {},
) {
  override get message() {
    return "Local migration timing history is unreadable or invalid.";
  }
}

export const migrationTimingCommand = Command.make("history", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Read local migration forecasts and actual times offline. Error in ms is actual minus predicted. A null forecast means the time is unknown.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      const home = yield* resolveBaseDir(
        Option.getOrUndefined(flags.baseDir) ?? Option.getOrUndefined(configured),
      );
      const history = yield* Timing.MigrationTiming.pipe(
        Effect.flatMap((timing) => timing.read),
        Effect.provide(Timing.layer(home)),
      );
      if (history === null) return yield* new TimingHistoryUnavailable();
      const encode = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown, flags.json ? {} : { space: 2 }),
      );
      yield* Console.log(yield* encode({ ...history, runs: history.runs.map(Timing.reportRun) }));
    }),
  ),
);
