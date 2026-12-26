import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { bootSimulator } from "./boot-simulator.ts";

NodeTest.test(
  "boots in the build queue when the Mac has one, and directly otherwise",
  async (t) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-showcase-boot-"));
    t.after(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const commands = [];
    const boot = () =>
      bootSimulator("UDID", async (command, args) => void commands.push([command, ...args]), {
        HOME: home,
        PATH: "",
      });

    await boot();
    NodeAssert.deepEqual(commands.splice(0), [
      ["xcrun", "simctl", "boot", "UDID"],
      ["xcrun", "simctl", "bootstatus", "UDID", "-b"],
    ]);

    const gate = NodePath.join(home, ".local", "bin", "build-gate");
    await NodeFSP.mkdir(NodePath.dirname(gate), { recursive: true });
    await NodeFSP.writeFile(gate, "", { mode: 0o755 });
    await boot();
    NodeAssert.deepEqual(commands, [
      [gate, "sim-boot", "--label", "Jones Code showcase simulator", "UDID"],
    ]);
  },
);
