// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Exercises the detached launcher's file operations on temporary homes with explicit file times.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { qualifiedRuntimeSelectionPath, withQualifiedRuntimeLock } from "./qualifiedRuntime.ts";
import {
  hostBuildConsumers,
  systemdUnits,
  type BuildConsumerSource,
} from "./runtimeBuildConsumers.ts";
import {
  RETIRED_BUILDS_DIRECTORY,
  removeRetiredBuilds,
  reviewRuntimeBuilds,
  runRuntimeRetention,
  RUNTIME_RETENTION_PLAN_FILE,
  type RuntimeRetentionPlan,
} from "./runtimeStagingRetention.ts";

const version = (day: number) => `0.1.0-preview.202610${String(day).padStart(2, "0")}.100.1`;
const LAUNCHER = version(1);
const OLD = version(2);
const OTHER = version(3);
const ROLLBACK = version(4);
const ACTIVE = version(5);
const EVERY = [LAUNCHER, OLD, OTHER, ROLLBACK, ACTIVE];
const NOW = Date.parse("2026-10-20T00:00:00.000Z");
const LONG_AGO = new Date("2026-10-06T00:00:00.000Z");

const idle: BuildConsumerSource = {
  processes: async () => [],
  services: async () => [],
  commands: async () => [],
};

const homes: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) await NodeFSP.rm(home, { recursive: true, force: true });
});

async function write(path: string, value: unknown) {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(path, typeof value === "string" ? value : JSON.stringify(value), {
    mode: 0o600,
  });
}

class Home {
  readonly base: string;
  constructor(base: string) {
    this.base = base;
  }
  runtime(...parts: ReadonlyArray<string>) {
    return NodePath.join(this.base, "runtime", ...parts);
  }
  build(name: string) {
    return this.runtime("versions", name);
  }
  retired(name: string) {
    return this.runtime(RETIRED_BUILDS_DIRECTORY, name);
  }
  async addBuild(name: string, at = LONG_AGO) {
    await write(NodePath.join(this.build(name), "t3"), "program");
    await write(NodePath.join(this.build(name), "client", "index.html"), "page");
    const sentinel = NodePath.join(this.build(name), ".install-complete");
    await write(sentinel, name);
    await NodeFSP.utimes(sentinel, at, at);
    await NodeFSP.utimes(this.build(name), at, at);
  }
  builds() {
    return NodeFSP.readdir(this.runtime("versions")).then((names) => names.sort());
  }
  setMode(installRetention: string) {
    return write(NodePath.join(this.base, "userdata", "settings.json"), {
      storageCleanup: { installRetention },
    });
  }
  setState(update?: Record<string, unknown>) {
    return write(this.runtime("service-state.json"), {
      protocol: 4,
      activeVersion: ACTIVE,
      ...(update === undefined ? {} : { update: { id: NodeCrypto.randomUUID(), ...update } }),
    });
  }
  async addOperation(currentVersion: string, targetVersion: string, status?: string) {
    const id = NodeCrypto.randomUUID();
    const record = { schema: 1, operationId: id, binding: { currentVersion, targetVersion } };
    await write(this.runtime("jones-update-operations", `${id}.json`), record);
    if (status !== undefined)
      await write(this.runtime("jones-update-operations", `${id}.outcome.json`), {
        ...record,
        status,
      });
    return id;
  }
  review(consumers: Partial<BuildConsumerSource> = {}) {
    return reviewRuntimeBuilds({
      baseDir: this.base,
      launcherVersion: LAUNCHER,
      now: NOW,
      consumers: { ...idle, ...consumers },
    });
  }
  async plan(): Promise<RuntimeRetentionPlan> {
    return JSON.parse(await NodeFSP.readFile(this.runtime(RUNTIME_RETENTION_PLAN_FILE), "utf8"));
  }
}

/** Five finished builds: the launcher's, two unused ones, the rollback build and the running one. */
async function makeHome(mode: "propose" | "retire" = "retire"): Promise<Home> {
  const base = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-build-retention-")),
  );
  homes.push(base);
  const home = new Home(base);
  for (const name of EVERY) await home.addBuild(name);
  await home.setMode(mode);
  await home.setState({ fromVersion: ROLLBACK, targetVersion: ACTIVE, status: "committed" });
  return home;
}

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );
const reasonsFor = (plan: RuntimeRetentionPlan, name: string) =>
  plan.held.find((entry) => entry.version === name)?.reasons;

/** A stage the current or an earlier build selected, as staging leaves it on disk. */
function stagedRuntime(home: Home, activeVersion: string, target: string) {
  return {
    protocol: 1,
    stagedHandle: NodeCrypto.randomUUID(),
    binding: {
      baseDir: home.base,
      dbPath: NodePath.join(home.base, "userdata", "statev2.sqlite"),
      environmentId: "fixture",
      activeVersion,
      activeSourceSha: "a".repeat(40),
    },
    receipt: {
      protocol: 1,
      repository: "Jones-Systems/Jones-Code",
      channel: "jones-main",
      version: target,
      sourceSha: "b".repeat(40),
      sourceTree: "c".repeat(40),
      installedSourceSha: "a".repeat(40),
      runId: 1,
      runAttempt: 1,
      artifactId: 1,
      workflow: ".github/workflows/artifact-cli-linux.yml",
      artifactDigest: `sha256:${"d".repeat(64)}`,
      archiveSha256: "e".repeat(64),
      payloadSha256: "f".repeat(64),
      platform: "linux",
      architecture: "x64",
    },
  } as const;
}

describe("old installed builds", () => {
  it("only proposes by default, with the sizes the owner would get back", async () => {
    const home = await makeHome("propose");
    await NodeFSP.rm(NodePath.join(home.base, "userdata"), { recursive: true });
    const { retired } = await home.review();
    expect(retired).toEqual([]);
    expect(await home.builds()).toEqual(EVERY);
    const plan = await home.plan();
    expect(plan.mode).toBe("propose");
    expect(plan.candidates.map((entry) => entry.version)).toEqual([OLD, OTHER]);
    expect(plan.reclaimableBytes).toBeGreaterThan(0);
    expect(reasonsFor(plan, LAUNCHER)).toEqual(["launcher"]);
    expect(reasonsFor(plan, ROLLBACK)).toEqual(["update", "rollback"]);
    expect(reasonsFor(plan, ACTIVE)).toEqual(["active", "update"]);
    expect(await removeRetiredBuilds(home.base)).toEqual({ removed: [], failed: [] });
  });

  it("removes only proved unused builds under Retire", async () => {
    const home = await makeHome();
    const lines: string[] = [];
    const { removal } = await runRuntimeRetention({
      baseDir: home.base,
      launcherVersion: LAUNCHER,
      now: NOW,
      consumers: idle,
      log: (line) => lines.push(line),
    });
    // Nothing can start them from here on, even while their files are still being deleted.
    expect(await home.builds()).toEqual([LAUNCHER, ROLLBACK, ACTIVE]);
    await removal;
    expect(await NodeFSP.readdir(home.runtime(RETIRED_BUILDS_DIRECTORY))).toEqual([]);
    expect(lines.join("")).toContain(`removed ${OLD}, ${OTHER}.`);
  });

  const keepers: ReadonlyArray<
    readonly [string, string, (home: Home) => Promise<Partial<BuildConsumerSource> | void>]
  > = [
    ["a running process", "process", async () => ({ processes: async () => [`/x/${OLD}/t3`] })],
    [
      "a service definition",
      "service",
      async () => ({ services: async () => [`ExecStart=/x/versions/${OLD}/t3 serve`] }),
    ],
    ["a command link", "command", async () => ({ commands: async () => [`/x/${OLD}/t3`] })],
    [
      "a download's storage slot",
      "staged",
      async (home) => {
        const handle = NodeCrypto.randomUUID();
        await write(home.runtime("jones-stage-storage", `${handle}.json`), {
          schema: 1,
          handle,
          version: OLD,
          mode: "legacy",
        });
      },
    ],
    [
      "the running build's selection",
      "staged",
      async (home) => {
        const stage = stagedRuntime(home, ACTIVE, OLD);
        await write(home.runtime("staged-updates", `${stage.stagedHandle}.json`), stage);
        await write(qualifiedRuntimeSelectionPath(stage.binding), stage);
      },
    ],
    [
      "the rollback build's selection",
      "staged",
      async (home) => {
        const stage = stagedRuntime(home, ROLLBACK, OLD);
        await write(home.runtime("staged-updates", `${stage.stagedHandle}.json`), stage);
        await write(qualifiedRuntimeSelectionPath(stage.binding), stage);
      },
    ],
    [
      "an operation without an outcome",
      "update",
      async (home) => {
        await home.addOperation(ACTIVE, OLD);
      },
    ],
    [
      "a failed operation nobody settled",
      "update",
      async (home) => {
        await home.addOperation(ACTIVE, OLD, "failed");
      },
    ],
    [
      "the launcher's pending link",
      "launcher",
      async (home) => {
        await NodeFSP.mkdir(home.runtime("launcher"), { mode: 0o700 });
        await NodeFSP.symlink(`../versions/${OLD}`, home.runtime("launcher", "pending"));
      },
    ],
    [
      "a launcher handoff",
      "launcher",
      async (home) => {
        await write(home.runtime("launcher", "handoff", "x.requested.json"), {
          targetVersion: OLD,
        });
        await NodeFSP.symlink("x.requested.json", home.runtime("launcher", "handoff", "latest"));
      },
    ],
    [
      "the saved service definition",
      "launcher",
      (home) => write(home.runtime("launcher", "previous-service-definition"), `/x/${OLD}/t3`),
    ],
    [
      "the copied launcher",
      "launcher",
      (home) => write(home.runtime("service-launcher", ".install-complete"), `${OLD}\n`),
    ],
    [
      "an unfinished host setup",
      "launcher",
      (home) =>
        write(home.runtime("jones-host-adoption.json"), {
          status: "pending",
          launcherVersion: OLD,
        }),
    ],
    [
      "a publication less than a day old",
      "recent",
      (home) => home.addBuild(OLD, new Date(NOW - 60_000)),
    ],
    [
      "a publication dated in the future",
      "recent",
      (home) => home.addBuild(OLD, new Date(NOW + 1e9)),
    ],
    [
      "an unfinished install",
      "unrecognized",
      (home) => NodeFSP.rm(NodePath.join(home.build(OLD), ".install-complete")),
    ],
    [
      "a build that is a link",
      "unrecognized",
      async (home) => {
        await NodeFSP.rename(home.build(OLD), NodePath.join(home.base, "elsewhere"));
        await NodeFSP.symlink(NodePath.join(home.base, "elsewhere"), home.build(OLD));
      },
    ],
  ];
  it.each(keepers)("keeps a build because of %s", async (_name, reason, arrange) => {
    const home = await makeHome();
    const consumers = (await arrange(home)) ?? {};
    const { plan, retired } = await home.review(consumers);
    expect(reasonsFor(plan, OLD)).toEqual([reason]);
    expect(await exists(home.build(OLD))).toBe(true);
    // The rule is per build: the other unused one still goes.
    expect(retired).toEqual([OTHER]);
  });

  it("still knows the rollback build after a later update failed", async () => {
    const home = await makeHome();
    const failed = version(6);
    await home.addBuild(failed);
    await home.addOperation(ROLLBACK, ACTIVE, "committed");
    // The state now names only the running build and the failed one.
    await home.setState({ fromVersion: ACTIVE, targetVersion: failed, status: "rolled-back" });
    const { plan, retired } = await home.review();
    expect(reasonsFor(plan, ROLLBACK)).toEqual(["rollback"]);
    expect(reasonsFor(plan, failed)).toEqual(["update"]);
    expect(retired).toEqual([OLD, OTHER]);
  });

  it("does not keep builds that only finished history names", async () => {
    const home = await makeHome();
    await home.addOperation(OLD, OTHER, "committed");
    await home.addOperation(OTHER, OLD, "rolled-back");
    const failed = await home.addOperation(OLD, OTHER, "failed");
    await write(home.runtime("jones-update-settlements", `${failed}.json`), { status: "failed" });
    await write(home.runtime("jones-host-adoption.json"), { status: "applied", from: OLD });
    // Every past build leaves its own selection behind; only builds that can run again count.
    const stage = stagedRuntime(home, OLD, OTHER);
    await write(home.runtime("staged-updates", `${stage.stagedHandle}.json`), stage);
    await write(qualifiedRuntimeSelectionPath(stage.binding), stage);
    expect((await home.review()).retired).toEqual([OLD, OTHER]);
  });

  const unknowns: ReadonlyArray<
    readonly [string, (home: Home) => Promise<Partial<BuildConsumerSource> | void>]
  > = [
    [
      "an update is being installed",
      (home) =>
        home.setState({
          fromVersion: ACTIVE,
          targetVersion: version(6),
          status: "pending",
          phase: "accepted",
          dbPath: "/x",
        }),
    ],
    ["the service state is unreadable", (home) => write(home.runtime("service-state.json"), "{")],
    ["no record names the rollback build", (home) => home.setState()],
    [
      "the desktop app owns the folder",
      (home) => write(home.runtime("jones-active-install.json"), "{}"),
    ],
    [
      "a selection is unknown",
      (home) => write(home.runtime("jones-updates", "selections", "x"), ""),
    ],
    ["a storage slot is unknown", (home) => write(home.runtime("jones-stage-storage", "x"), "")],
    ...(["processes", "services", "commands"] as const).map(
      (reader) =>
        [
          `${reader} cannot be read`,
          async () => ({
            [reader]: async () => {
              throw new Error("unreadable");
            },
          }),
        ] as const,
    ),
  ];
  it.each(unknowns)("keeps every build when %s", async (_name, arrange) => {
    const home = await makeHome();
    const { plan, retired } = await home.review((await arrange(home)) ?? {});
    expect(retired).toEqual([]);
    expect(plan.candidates).toEqual([]);
    expect(plan.unknown).toBeTruthy();
    expect(reasonsFor(plan, OLD)).toEqual(["unknown-user"]);
    expect(await home.builds()).toEqual(EVERY);
  });

  it("keeps every build under a setting it does not know", async () => {
    const home = await makeHome();
    await home.setMode("purge");
    await expect(home.review()).rejects.toThrow(/Install retention setting/);
    expect(await home.builds()).toEqual(EVERY);
  });

  it("puts a build back when a process started it during the check", async () => {
    const home = await makeHome();
    let scans = 0;
    const { retired } = await home.review({
      processes: async () => ((scans += 1) === 1 ? [] : [`${home.retired(OLD)}/t3`]),
    });
    expect(retired).toEqual([OTHER]);
    expect(await exists(NodePath.join(home.build(OLD), ".install-complete"))).toBe(true);
  });

  it("puts every build back when the second process check fails", async () => {
    const home = await makeHome();
    let scans = 0;
    const { retired } = await home.review({
      processes: async () => {
        if ((scans += 1) > 1) throw new Error("unreadable");
        return [];
      },
    });
    expect(retired).toEqual([]);
    expect(await home.builds()).toEqual(EVERY);
  });

  it("restores a build moved before a crash, whatever the setting is now", async () => {
    const home = await makeHome("propose");
    await NodeFSP.mkdir(home.runtime(RETIRED_BUILDS_DIRECTORY), { mode: 0o700 });
    await NodeFSP.rename(home.build(OLD), home.retired(OLD));
    expect(await removeRetiredBuilds(home.base)).toEqual({ removed: [], failed: [] });
    const { restored } = await home.review();
    expect(restored).toEqual([OLD]);
    expect(await home.builds()).toEqual(EVERY);
  });

  it("finishes a removal that crashed halfway, but only under Retire", async () => {
    const home = await makeHome("propose");
    await NodeFSP.mkdir(home.runtime(RETIRED_BUILDS_DIRECTORY), { mode: 0o700 });
    await NodeFSP.rename(home.build(OLD), home.retired(OLD));
    await NodeFSP.rm(NodePath.join(home.retired(OLD), ".install-complete"));
    await NodeFSP.rm(NodePath.join(home.retired(OLD), "client"), { recursive: true });
    expect((await home.review()).restored).toEqual([]);
    expect(await removeRetiredBuilds(home.base)).toEqual({ removed: [], failed: [] });
    expect(await exists(home.build(OLD))).toBe(false);

    await home.setMode("retire");
    // Downloaded again since; the leftover's removal must not touch the new copy.
    await home.addBuild(OLD, new Date(NOW));
    expect(await removeRetiredBuilds(home.base, () => true)).toEqual({ removed: [], failed: [] });
    expect(await removeRetiredBuilds(home.base)).toEqual({ removed: [OLD], failed: [] });
    expect(await exists(NodePath.join(home.build(OLD), "client", "index.html"))).toBe(true);
  });

  it("changes nothing while a download, install or other cleanup holds the lock", async () => {
    const home = await makeHome();
    await withQualifiedRuntimeLock(home.base, "qualified-runtime-lock", async () => {
      await expect(home.review()).rejects.toThrow(/already owns/);
    });
    expect(await home.builds()).toEqual(EVERY);
    expect(await exists(home.runtime(RUNTIME_RETENTION_PLAN_FILE))).toBe(false);
  });

  it("removes nothing new when the plan cannot be saved, and still clears old leftovers", async () => {
    const home = await makeHome();
    // Stands in for a full disk: the plan's final write fails.
    await NodeFSP.mkdir(home.runtime(RUNTIME_RETENTION_PLAN_FILE));
    await write(NodePath.join(home.retired(version(9)), "t3"), "leftover");
    const lines: string[] = [];
    const { removal } = await runRuntimeRetention({
      baseDir: home.base,
      launcherVersion: LAUNCHER,
      now: NOW,
      consumers: idle,
      log: (line) => lines.push(line),
    });
    await removal;
    expect(await home.builds()).toEqual(EVERY);
    expect(lines[0]).toContain("all kept. The check did not finish");
    expect(await exists(home.retired(version(9)))).toBe(false);
    expect(
      (await NodeFSP.readdir(home.runtime())).filter((name) =>
        name.startsWith(`${RUNTIME_RETENTION_PLAN_FILE}.`),
      ),
    ).toEqual([]);
  });
});

describe("what this host may start", () => {
  it("reads unit files, drop-ins and enablement links", async () => {
    const home = await makeHome();
    const units = NodePath.join(home.base, "units");
    await write(NodePath.join(units, "a.service"), `ExecStart=/x/${OLD}/t3`);
    await write(NodePath.join(units, "a.service.d", "z.conf"), `ExecStart=/x/${OTHER}/t3`);
    await NodeFSP.mkdir(NodePath.join(units, "default.target.wants"));
    await NodeFSP.symlink(
      `/gone/${ROLLBACK}/b.service`,
      NodePath.join(units, "default.target.wants", "b.service"),
    );
    const text = (await systemdUnits(units, true)).join("\n");
    for (const name of [OLD, OTHER, ROLLBACK]) expect(text).toContain(name);
    expect(await systemdUnits(NodePath.join(units, "missing"), true)).toEqual([]);
  });

  it("follows command links and wrapper scripts, including recorded ones", async () => {
    const home = await makeHome();
    const bin = NodePath.join(home.base, "bin");
    await write(NodePath.join(bin, "wrapper"), `#!/bin/sh\nexec '${home.build(OLD)}/t3' "$@"\n`);
    await NodeFSP.symlink(NodePath.join(home.build(OTHER), "t3"), NodePath.join(bin, "t3"));
    const recorded = NodePath.join(home.base, "custom", "t3");
    await write(recorded, `#!/bin/sh\nexec '${home.build(ROLLBACK)}/t3' "$@"\n`);
    await write(home.runtime("launchers"), `\n${recorded}\n/gone/t3\n`);
    vi.stubEnv("T3CODE_INSTALL_BIN_DIR", bin);
    // The service's own PATH names the running build; that alone is not a command link.
    vi.stubEnv("PATH", home.build(ACTIVE));
    const text = (await hostBuildConsumers().commands(home.base)).join("\n");
    for (const name of [OLD, OTHER, ROLLBACK]) expect(text).toContain(name);
    expect(text).not.toContain(ACTIVE);
  });

  it("lists this very process, or refuses to answer", async () => {
    const self = await NodeFSP.realpath(process.execPath);
    expect((await hostBuildConsumers().processes()).join("\n")).toContain(self);
    await expect(hostBuildConsumers("win32").processes()).rejects.toThrow(/cannot be listed/);
    await expect(hostBuildConsumers("win32").services()).rejects.toThrow(/cannot be listed/);
  });
});
