// oxlint-disable effecttsgo/node-builtin-import -- Qualification fixture boundary; the harness owns this directory.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execute = NodeUtil.promisify(NodeChildProcess.execFile);

/**
 * Flush the freshly written qualification fixture before measured windows.
 * Otherwise background writeback of roughly a gigabyte of fixture files lands
 * in window 0 and inflates its writer commit tail in one arm but not the other.
 * Linux syncs only the fixture's filesystem; macOS `sync` has no such scope.
 */
export async function syncFixture(directory: string) {
  if (!NodePath.isAbsolute(directory)) throw new Error("Fixture sync requires an absolute path");
  const started = performance.now();
  const platform = HostProcess.Platform.defaultValue();
  if (platform === "linux") await execute("sync", ["-f", directory], { timeout: 300_000 });
  else await execute("/bin/sync", [], { timeout: 300_000 });
  return {
    method: platform === "linux" ? "syncfs" : "sync",
    durationMs: performance.now() - started,
  };
}
