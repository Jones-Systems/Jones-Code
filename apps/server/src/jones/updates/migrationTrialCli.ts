import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { JonesMigrationSeconds } from "@t3tools/contracts/jones/installPlan";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "../../cli/config.ts";
import { controlMigrationTrial, TrialDigest } from "./migrationTrialClient.ts";

const common = {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
};
const target = {
  ...common,
  environmentId: Flag.String("environment-id").pipe(Flag.withSchema(EnvironmentId)),
  transactionId: Flag.String("transaction-id").pipe(Flag.withSchema(TrialDigest)),
  trialId: Flag.String("trial-id").pipe(Flag.withSchema(TrialDigest)),
  requestId: Flag.String("request-id").pipe(
    Flag.withSchema(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/))),
    Flag.withDescription("Choose a unique ID. Reuse it only for the same request on this trial."),
  ),
};
const print = (json: boolean) => (result: unknown) =>
  Console.log(JSON.stringify(result, undefined, json ? undefined : 2));

export const migrationTrialCommands = [
  Command.make("status", common).pipe(
    Command.withDescription(
      "Inspect the local helper's live startup trial and exact target. The 90-second checkpoint is informational.",
    ),
    Command.withHandler(({ baseDir, json }) =>
      controlMigrationTrial(baseDir, { action: "status" }).pipe(Effect.flatMap(print(json))),
    ),
  ),
  Command.make("extend", {
    ...target,
    seconds: Flag.Int("seconds").pipe(Flag.withSchema(JonesMigrationSeconds)),
  }).pipe(
    Command.withDescription(
      "Add seconds to this trial's original startup budget, up to 1800 seconds total.",
    ),
    Command.withHandler(({ baseDir, json, ...fields }) =>
      controlMigrationTrial(baseDir, { action: "extend", ...fields }).pipe(
        Effect.flatMap(print(json)),
      ),
    ),
  ),
  Command.make("stop", {
    ...target,
    confirm: Flag.Boolean("confirm").pipe(Flag.withDefault(false)),
  }).pipe(
    Command.withDescription(
      "Stop this trial before commit. Acceptance does not prove rollback or restart.",
    ),
    Command.withHandler(({ baseDir, json, ...fields }) =>
      controlMigrationTrial(baseDir, { action: "stop", ...fields }).pipe(
        Effect.flatMap(print(json)),
      ),
    ),
  ),
] as const;
