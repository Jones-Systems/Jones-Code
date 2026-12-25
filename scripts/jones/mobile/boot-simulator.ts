// oxlint-disable effecttsgo/node-builtin-import -- This standalone Node runner starts host commands directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

type RunCommand = (command: string, args: ReadonlyArray<string>) => Promise<void>;

/** Boots a simulator and waits until it is ready, in the Mac's build queue when it has one. */
export async function bootSimulator(
  udid: string,
  runCommand: RunCommand,
  environment: NodeJS.ProcessEnv = NodeProcess.env,
): Promise<void> {
  const gate = [
    ...(environment.PATH ?? "").split(NodePath.delimiter).filter(Boolean),
    NodePath.join(environment.HOME ?? NodeOS.homedir(), ".local", "bin"),
  ]
    .map((directory) => NodePath.join(directory, "build-gate"))
    .find((file) => NodeFS.existsSync(file));
  if (gate === undefined) {
    await runCommand("xcrun", ["simctl", "boot", udid]);
    await runCommand("xcrun", ["simctl", "bootstatus", udid, "-b"]);
    return;
  }
  // `sim-boot` waits in line, prints its place, and returns once the simulator has finished booting.
  await runCommand(gate, ["sim-boot", "--label", "Jones Code showcase simulator", udid]);
}
