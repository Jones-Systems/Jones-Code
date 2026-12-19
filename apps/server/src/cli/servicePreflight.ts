import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { readJonesStartupGateProtocol } from "../jones/updates/trialStartup.ts";
import packageJson from "../../package.json" with { type: "json" };
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { QUALIFIED_RECOVERY_PROTOCOL } from "../jones/cloud/qualifiedRuntime.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import { jonesMigrationEntries } from "../jones/persistence/JonesMigrations.ts";
import { readMigrationPlan } from "../jones/updates/migrationPlan.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    Console.log(
      JSON.stringify(
        runServicePreflight({
          databasePath,
          launcherProtocol,
          ...(launcherProtocol === 3
            ? {}
            : {
                startupGateProtocol: readJonesStartupGateProtocol(),
                qualifiedRecoveryProtocol: QUALIFIED_RECOVERY_PROTOCOL,
              }),
          migrationPlanResult: readMigrationPlan({
            databasePath,
            upstream: migrationManifest,
            jones: jonesMigrationEntries.map(([id, name]) => [id, name] as const),
          }),
        }),
      ),
    ).pipe(Effect.asVoid),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
