// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off globalConsole:off - A standalone CLI over a test-owned trace file.
/**
 * Runs the headless fleet rehearsal serially in test-owned temporary homes and prints its trace.
 * Usage: node scripts/jones/updates/rehearse-fleet.ts [--json] [--scenario <id>] [--compare <baseline.json>] [--out <file>]
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import {
  compareRehearsal,
  formatRehearsalRun,
  type RehearsalRun,
} from "../../../apps/server/integration/jones-e2e/installRehearsal/trace.ts";

const args = NodeUtil.parseArgs({
  options: {
    json: { type: "boolean", default: false },
    scenario: { type: "string" },
    compare: { type: "string" },
    out: { type: "string" },
  },
});

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const server = NodePath.join(root, "apps", "server");
const testFile = "integration/jones-e2e/installRehearsal/fleetRehearsal.integration.test.ts";

const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-rehearsal-trace-"));
try {
  const traceFile = NodePath.join(scratch, "trace.json");
  const status = await new Promise<number>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      NodePath.join(root, "node_modules", ".bin", "vp"),
      ["test", "run", testFile, "--maxWorkers=1"],
      {
        cwd: server,
        stdio: ["ignore", args.values.json ? "ignore" : "inherit", "inherit"],
        env: {
          ...process.env,
          JONES_REHEARSAL_TRACE_OUT: traceFile,
          JONES_REHEARSAL_SCENARIO: args.values.scenario ?? "",
        },
      },
    );
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  const text = await NodeFSP.readFile(traceFile, "utf8").catch(() => undefined);
  if (text === undefined) {
    console.error(`The rehearsal wrote no trace (Vitest exited ${status}).`);
    process.exitCode = 2;
  } else {
    const run = JSON.parse(text) as RehearsalRun;
    if (args.values.out !== undefined) await NodeFSP.writeFile(args.values.out, text);
    const differences =
      args.values.compare === undefined
        ? undefined
        : compareRehearsal(
            JSON.parse(await NodeFSP.readFile(args.values.compare, "utf8")) as RehearsalRun,
            run,
          );
    if (args.values.json) console.log(JSON.stringify({ run, differences }, null, 2));
    else {
      console.log(formatRehearsalRun(run));
      if (differences !== undefined)
        console.log(
          differences.length === 0
            ? "No behavioral differences from the baseline."
            : [
                `${differences.length} behavioral difference(s) from the baseline:`,
                ...differences.map(
                  (d) =>
                    `  ${d.scenario} ${d.kind}: ${JSON.stringify(d.baseline)} -> ${JSON.stringify(d.current)}`,
                ),
              ].join("\n"),
        );
    }
    process.exitCode = !run.ok || status !== 0 ? 1 : (differences?.length ?? 0) > 0 ? 3 : 0;
  }
} finally {
  await NodeFSP.rm(scratch, { recursive: true, force: true });
}
