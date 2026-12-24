/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- entrypoint detection is a Node filesystem boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { describe, expect, it, vi } from "vite-plus/test";

import { renderBootServiceUnit } from "./cloud/bootService.ts";
import { JONES_BOOT_SERVICE_IDENTITY } from "./jones/hostService/identity.ts";
import { isEntrypoint } from "./entrypoint.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const binPath = NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url));
const isLinux = HostProcess.Platform.defaultValue() === "linux";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-entrypoint-test-"));

describe("isEntrypoint", () => {
  it("matches the entrypoint path when the runtime has no import.meta.main", () => {
    // Node 22.16, 22.17 and 23.11 are inside `engines.node` but leave it undefined.
    const dir = makeTempDir();
    const entry = NodePath.join(dir, "bin.mjs");
    NodeFS.writeFileSync(entry, "");

    expect(
      isEntrypoint({
        moduleUrl: NodeURL.pathToFileURL(entry).href,
        entryPath: entry,
        runtimeMain: undefined,
      }),
    ).toBe(true);
  });

  it.skipIf(!symlinksSupported)(
    "matches through a symlinked entrypoint, as npm and npx install it",
    () => {
      const dir = makeTempDir();
      const real = NodePath.join(dir, "bin.mjs");
      const link = NodePath.join(dir, "t3");
      NodeFS.writeFileSync(real, "");
      NodeFS.symlinkSync(real, link);

      // macOS temp directories can be symlinks; Node resolves module URLs to real paths.
      expect(
        isEntrypoint({
          moduleUrl: NodeURL.pathToFileURL(NodeFS.realpathSync(real)).href,
          entryPath: link,
          runtimeMain: undefined,
        }),
      ).toBe(true);
    },
  );

  it.skipIf(!isLinux)("sets /proc/<pid>/comm to t3 without overwriting /proc/<pid>/cmdline", () => {
    const dir = makeTempDir();
    try {
      const probePath = NodePath.join(dir, "probe.mjs");
      const outputPath = NodePath.join(dir, "proc.json");
      NodeFS.writeFileSync(
        probePath,
        [
          'import * as NodeFS from "node:fs";',
          'process.on("exit", () => {',
          "  NodeFS.writeFileSync(",
          "    process.env.T3_ENTRYPOINT_PROBE_OUT,",
          "    JSON.stringify({",
          '      comm: NodeFS.readFileSync(`/proc/${process.pid}/comm`, "utf8").trim(),',
          '      cmdline: NodeFS.readFileSync(`/proc/${process.pid}/cmdline`, "utf8")',
          '        .split("\\0")',
          "        .filter((arg) => arg.length > 0),",
          "    }),",
          "  );",
          "});",
        ].join("\n"),
      );

      const cliArgs = ["serve", "--host", "127.0.0.1", "--port", "3773", "--help"];
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["--import", NodeURL.pathToFileURL(probePath).href, binPath, ...cliArgs],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            T3_ENTRYPOINT_PROBE_OUT: outputPath,
          },
        },
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const proc = JSON.parse(NodeFS.readFileSync(outputPath, "utf8")) as {
        comm: string;
        cmdline: string[];
      };
      expect(proc.comm).toBe("t3");
      expect(proc.cmdline.slice(-cliArgs.length - 1)).toEqual([binPath, ...cliArgs]);
      expect(proc.cmdline.join(" ")).toMatch(/ serve --host 127\.0\.0\.1 --port \d+/);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("t3 CLI", () => {
  // regression: #62813
  it.skipIf(!isLinux)("doctor restarts the service when its terminal hangs up", () => {
    const dir = makeTempDir();
    try {
      const baseDir = NodePath.join(dir, "t3-home");
      const stateDir = NodePath.join(baseDir, "userdata");
      const binDir = NodePath.join(dir, "bin");
      const unitPath = NodePath.join(
        dir,
        ".config",
        "systemd",
        "user",
        JONES_BOOT_SERVICE_IDENTITY.systemdUnitFile,
      );
      const calls = NodePath.join(dir, "calls.log");
      for (const path of [stateDir, binDir, NodePath.dirname(unitPath)]) {
        NodeFS.mkdirSync(path, { recursive: true });
      }
      const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
      database.exec("CREATE TABLE fixture (id INTEGER)");
      database.close();
      NodeFS.writeFileSync(
        unitPath,
        renderBootServiceUnit(
          {
            program: ["/usr/bin/t3", "__service-launcher"],
            baseDir,
            logPath: NodePath.join(dir, "boot-service.log"),
            unitPath,
          },
          JONES_BOOT_SERVICE_IDENTITY,
        ),
      );
      // Closing an SSH session sends SIGHUP; sending it from the stop step needs no timing.
      NodeFS.writeFileSync(
        NodePath.join(binDir, "systemctl"),
        `#!/bin/sh\necho "$2" >> "${calls}"\nif [ "$2" = stop ]; then kill -HUP "$PPID"; fi\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(binDir, "busctl"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });

      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [binPath, "doctor", "--fix", "--base-dir", baseDir],
        { encoding: "utf8", env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin` } },
      );

      const steps = NodeFS.readFileSync(calls, "utf8").trim().split("\n");
      expect(steps, `${result.stdout}\n${result.stderr}`).toContain("stop");
      expect(steps.slice(steps.indexOf("stop"))).toContain("restart");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unexpected failure on stderr, so --json stdout stays empty", () => {
    const dir = makeTempDir();
    try {
      const baseDir = NodePath.join(dir, "not-a-directory");
      NodeFS.writeFileSync(baseDir, "");

      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [binPath, "thread", "list", "--json", "--base-dir", baseDir],
        { encoding: "utf8" },
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("ERROR");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bin dispatch", () => {
  it.for(["acp-mcp-bridge", "acp-mcp-call", undefined] as const)(
    "preserves lazy routing for %s",
    async (command) => {
      const previousArgv = process.argv;
      const events: unknown[] = [];
      vi.resetModules();
      vi.doMock("./entrypoint.ts", () => ({ isEntrypoint: () => true }));
      vi.doMock("./mcp/AcpMcpStdioBridge.ts", () => {
        events.push("load-acp");
        return {
          runAcpMcpCliFastPath: async (actual: string, args: string[]) => {
            events.push(["run-acp", actual, args]);
          },
        };
      });
      vi.doMock("./cli/consoleStdin.ts", () => {
        events.push("load-console");
        return {
          attachConsoleStdin: () => {
            events.push("attach-console");
          },
        };
      });
      vi.doMock("./binCli.ts", () => {
        events.push("load-cli");
        return {
          runCli: () => {
            events.push("run-cli");
          },
        };
      });
      try {
        process.argv =
          command === undefined
            ? [process.execPath, "fixture-bin"]
            : [process.execPath, "fixture-bin", command, "--fixture", "value"];
        await import("./bin.ts");
        expect(events).toEqual(
          command === undefined
            ? ["load-console", "attach-console", "load-cli", "run-cli"]
            : ["load-acp", ["run-acp", command, ["--fixture", "value"]]],
        );
      } finally {
        process.argv = previousArgv;
        for (const module of [
          "./entrypoint.ts",
          "./mcp/AcpMcpStdioBridge.ts",
          "./cli/consoleStdin.ts",
          "./binCli.ts",
        ])
          vi.doUnmock(module);
        vi.resetModules();
      }
    },
  );
});

describe("bin dispatch", () => {
  it.for(["acp-mcp-bridge", "acp-mcp-call", undefined] as const)(
    "preserves lazy routing for %s",
    async (command) => {
      const previousArgv = process.argv;
      const events: unknown[] = [];
      vi.resetModules();
      vi.doMock("./entrypoint.ts", () => ({ isEntrypoint: () => true }));
      vi.doMock("./mcp/AcpMcpStdioBridge.ts", () => {
        events.push("load-acp");
        return {
          runAcpMcpCliFastPath: async (actual: string, args: string[]) => {
            events.push(["run-acp", actual, args]);
          },
        };
      });
      vi.doMock("./cli/consoleStdin.ts", () => {
        events.push("load-console");
        return {
          attachConsoleStdin: () => {
            events.push("attach-console");
          },
        };
      });
      vi.doMock("./binCli.ts", () => {
        events.push("load-cli");
        return {
          runCli: () => {
            events.push("run-cli");
          },
        };
      });
      try {
        process.argv =
          command === undefined
            ? [process.execPath, "fixture-bin"]
            : [process.execPath, "fixture-bin", command, "--fixture", "value"];
        await import("./bin.ts");
        expect(events).toEqual(
          command === undefined
            ? ["load-console", "attach-console", "load-cli", "run-cli"]
            : ["load-acp", ["run-acp", command, ["--fixture", "value"]]],
        );
      } finally {
        process.argv = previousArgv;
        for (const module of [
          "./entrypoint.ts",
          "./mcp/AcpMcpStdioBridge.ts",
          "./cli/consoleStdin.ts",
          "./binCli.ts",
        ])
          vi.doUnmock(module);
        vi.resetModules();
      }
    },
  );
});
