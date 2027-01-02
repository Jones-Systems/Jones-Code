// oxlint-disable effecttsgo/node-builtin-import -- The sleep hold is a plain child process, replaced here by an emitter.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesRecoveryPreflight } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { describe, expect, it } from "vite-plus/test";
import {
  AWAKE_HOLD_SECONDS,
  awakeRefusal,
  holdAwake,
  identityRefusal,
  keychainRefusal,
  LOGIN_KEYCHAIN_STATUS_SOURCE,
  powerRefusal,
  type CommandResult,
  type RunCommand,
  type UnattendedRefusal,
} from "./guards.ts";
import { createUnattendedInstall, type UnattendedController } from "./unattendedInstall.ts";

const answer =
  (stdout: string, code: number | null = 0): RunCommand =>
  async () => ({ code, stdout, stderr: "" });

describe("laptop guards", () => {
  it("installs only on AC power", async () => {
    const battery =
      "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging";
    expect(await powerRefusal(answer("Now drawing from 'AC Power'\n"))).toBeUndefined();
    expect((await powerRefusal(answer(battery)))?.guard).toBe("on-battery");
    expect((await powerRefusal(answer("")))?.guard).toBe("power-unknown");
    expect((await powerRefusal(answer("Now drawing from 'AC Power'\n", 1)))?.guard).toBe(
      "power-unknown",
    );
  });

  it("installs only while the laptop is fully awake", async () => {
    const awake = "Current System Capabilities are: CPU Graphics Audio Network \n";
    expect(await awakeRefusal(answer(awake))).toBeUndefined();
    // A maintenance wake runs without graphics.
    expect((await awakeRefusal(answer(awake.replace("Graphics Audio ", ""))))?.guard).toBe(
      "not-awake",
    );
    expect((await awakeRefusal(answer("")))?.guard).toBe("wake-unknown");
    expect((await awakeRefusal(answer(awake, null)))?.guard).toBe("wake-unknown");
  });

  const keychain =
    (stdout: string, code: number | null = 0, tools = "/Library/Developer/CommandLineTools\n") =>
    async (command: string): Promise<CommandResult> => {
      if (command === "/usr/bin/xcode-select")
        return { code: tools === "" ? 2 : 0, stdout: tools, stderr: "" };
      // The system stub can open an install dialog, so it must never run.
      expect(command).toBe("/Library/Developer/CommandLineTools/usr/bin/python3");
      return { code, stdout, stderr: "" };
    };

  it("installs only with a login keychain confirmed unlocked", async () => {
    expect(await keychainRefusal(keychain("unlocked\n"))).toBeUndefined();
    expect((await keychainRefusal(keychain("locked\n")))?.guard).toBe("keychain-locked");
    for (const code of [3, 4, 5, null])
      expect((await keychainRefusal(keychain("", code)))?.guard).toBe("keychain-unknown");
    expect((await keychainRefusal(keychain("unlocked\n", 1)))?.guard).toBe("keychain-unknown");
    expect((await keychainRefusal(keychain("unlocked\n", 0, "")))?.guard).toBe("keychain-unknown");
  });

  it("switches keychain prompts off before it names a keychain", () => {
    const off = LOGIN_KEYCHAIN_STATUS_SOURCE.indexOf("SecKeychainSetUserInteractionAllowed(0)");
    const opened = LOGIN_KEYCHAIN_STATUS_SOURCE.indexOf("security.SecKeychainOpen(");
    expect(off).toBeGreaterThan(0);
    expect(opened).toBeGreaterThan(off);
    expect(LOGIN_KEYCHAIN_STATUS_SOURCE).not.toMatch(/Unlock\(|CopyPassword|FindGeneric/u);
  });
});

describe("signing identity guard", () => {
  const apps = { installed: "/Applications/Jones Code.app", staged: "/stage/Jones Code.app" };
  interface Signed {
    readonly bundleId?: string;
    readonly team?: string;
    readonly verifies?: boolean;
  }
  const developerId: Signed = { bundleId: "com.example.app", team: "ABCDE12345", verifies: true };
  /** `codesign` over two described bundles; it prints its description to stderr. */
  const codesign = (installed: Signed, staged: Signed) => {
    const requirements: string[] = [];
    const run: RunCommand = async (command, args): Promise<CommandResult> => {
      expect(command).toBe("/usr/bin/codesign");
      const signed = args.at(-1) === apps.installed ? installed : staged;
      if (args[0] === "-d")
        return {
          code: signed.bundleId === undefined ? 1 : 0,
          stdout: "",
          stderr: `Executable=/x\nIdentifier=${signed.bundleId}\nTeamIdentifier=${signed.team ?? "not set"}\n`,
        };
      requirements.push(args[args.indexOf("-R") + 1]!);
      return { code: signed.verifies === true ? 0 : 3, stdout: "", stderr: "" };
    };
    return { run, requirements };
  };

  it("accepts two valid Developer ID builds with one bundle ID and Team", async () => {
    const { run, requirements } = codesign(developerId, developerId);
    expect(await identityRefusal(run, apps)).toBeUndefined();
    expect(requirements).toHaveLength(2);
    for (const requirement of requirements) {
      expect(requirement).toContain('identifier "com.example.app"');
      expect(requirement).toContain('certificate leaf[subject.OU] = "ABCDE12345"');
      expect(requirement).toContain("anchor apple generic");
      expect(requirement).toContain("1.2.840.113635.100.6.1.13");
    }
  });

  it.each<[string, Signed, Signed, string]>([
    ["an ad-hoc installed app", { bundleId: "com.example.app" }, developerId, "not-developer-id"],
    ["an ad-hoc new app", developerId, { bundleId: "com.example.app" }, "not-developer-id"],
    ["an unsigned new app", developerId, {}, "not-developer-id"],
    [
      "a new app that fails verification",
      developerId,
      { ...developerId, verifies: false },
      "not-developer-id",
    ],
    [
      "an installed app that fails verification",
      { ...developerId, verifies: false },
      developerId,
      "not-developer-id",
    ],
    ["another Team", developerId, { ...developerId, team: "ZZZZZ99999" }, "identity-changed"],
    [
      "another bundle ID",
      developerId,
      { ...developerId, bundleId: "com.example.other" },
      "identity-changed",
    ],
    [
      "a bundle ID that would change the requirement",
      developerId,
      { ...developerId, bundleId: 'x" or anchor apple or identifier "y' },
      "not-developer-id",
    ],
  ])("refuses %s", async (_name, installed, staged, guard) => {
    const { run } = codesign(installed, staged);
    expect((await identityRefusal(run, apps))?.guard).toBe(guard);
  });
});

describe("sleep hold", () => {
  const hold = async (event: "spawn" | "error") => {
    const calls: unknown[] = [];
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      unref: () => calls.push("unref"),
      kill: () => calls.push("kill"),
    });
    const spawn = ((command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      queueMicrotask(() => child.emit(event, new Error("no caffeinate")));
      return child;
    }) as unknown as typeof NodeChildProcess.spawn;
    return { calls, release: await holdAwake(spawn) };
  };

  it("holds sleep off for a bounded time, without waking the laptop, until it is released", async () => {
    const { calls, release } = await hold("spawn");
    expect(AWAKE_HOLD_SECONDS).toBe(45 * 60);
    expect(calls).toEqual([["/usr/bin/caffeinate", "-i", "-s", "-t", "2700"], "unref"]);
    release?.();
    expect(calls.at(-1)).toBe("kill");
  });

  it("reports when the laptop cannot be held awake", async () => {
    expect((await hold("error")).release).toBeUndefined();
  });
});

const MINUTE = 60_000;
const handle = "a".repeat(64);
const target = {
  handle,
  version: "2",
  sourceSha: "b".repeat(40),
  installedApp: "/Applications/Jones Code.app",
  stagedApp: "/stage/Jones Code.app",
  recovery: {
    environmentId: EnvironmentId.make("fixture-laptop"),
    stagedHandle: handle,
    currentVersion: "1",
    expectedInstalledSource: "c".repeat(40),
  },
};
const jones: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "staged",
  capability: { check: true, download: true, install: true },
};
const preflight = (admissible: boolean): JonesRecoveryPreflight => ({
  protocol: 1,
  preflightId: "10000000-0000-4000-8000-000000000001",
  measuredAt: "2027-01-02T06:00:00.000Z",
  expiresAt: "2027-01-02T06:05:00.000Z",
  binding: target.recovery,
  firstInstall: false,
  stateBytes: 1,
  volumes: [],
  clone: { status: "proved" },
  policies: {
    cloneOrCopy: admissible ? { admissible } : { admissible, reason: "Not enough free space." },
    cloneRequired: { admissible },
  },
});
const installed = "install:true:10000000-0000-4000-8000-000000000001";

/** A laptop where every guard passes until `laptop` says otherwise. */
const fixture = () => {
  const laptop = {
    now: 0,
    power: "AC Power",
    capabilities: "CPU Graphics Audio Network",
    keychain: "unlocked",
    team: "ABCDE12345",
    busy: null as string | null,
    target: target as UnattendedController["unattendedTarget"],
    jones,
    recovery: async () => preflight(true),
    planHolds: async () => false,
    accepted: true,
    holds: true,
    latest: "d".repeat(40) as string | undefined,
    replaced: async (): Promise<UnattendedRefusal | undefined> => undefined,
  };
  const log: string[] = [];
  const run: RunCommand = async (command, args) => {
    const ok = (stdout: string, stderr = "") => ({ code: 0, stdout, stderr });
    if (command.endsWith("xcode-select")) return ok("/Library/Developer/CommandLineTools\n");
    if (command.endsWith("python3")) return ok(laptop.keychain);
    if (command.endsWith("codesign"))
      return ok("", `Identifier=com.example.app\nTeamIdentifier=${laptop.team}\n`);
    return args.includes("batt")
      ? ok(`Now drawing from '${laptop.power}'\n`)
      : ok(`Current System Capabilities are: ${laptop.capabilities}\n`);
  };
  const unattended = createUnattendedInstall({
    controller: {
      get busy() {
        return laptop.busy;
      },
      get state() {
        return { downloadedVersion: "2", jones: laptop.jones };
      },
      get unattendedTarget() {
        return laptop.target;
      },
      get latestAvailable() {
        return laptop.latest === undefined ? undefined : { source: laptop.latest };
      },
      recoveryPreflight: () => laptop.recovery(),
    },
    replaceStage: (stage, source) => {
      log.push(`replace:${stage === handle}:${source}`);
      return laptop.replaced();
    },
    planHolds: () => laptop.planHolds(),
    install: async (stage, preflightId) => {
      log.push(`install:${stage === handle}:${preflightId}`);
      return { accepted: laptop.accepted, completed: false, failed: false };
    },
    now: () => laptop.now,
    run,
    hold: async () => {
      if (!laptop.holds) return undefined;
      log.push("awake");
      return () => {
        log.push("released");
      };
    },
  });
  return { laptop, log, ...unattended };
};
type Laptop = ReturnType<typeof fixture>["laptop"];

describe("unattended install on the laptop", () => {
  it("installs the proved stage and keeps the laptop awake through the swap", async () => {
    const f = fixture();
    expect(await f.readiness(handle)).toBeUndefined();
    expect(f.log).toEqual([]);
    expect(await f.install(handle)).toEqual({ accepted: true, completed: false, failed: false });
    expect(f.log).toEqual(["awake", installed]);
  });

  it.each<[string, (laptop: Laptop) => void]>([
    ["on-battery", (laptop) => void (laptop.power = "Battery Power")],
    ["not-awake", (laptop) => void (laptop.capabilities = "CPU Network")],
    ["keychain-locked", (laptop) => void (laptop.keychain = "locked")],
    ["keychain-unknown", (laptop) => void (laptop.keychain = "")],
    ["not-developer-id", (laptop) => void (laptop.team = "not set")],
    ["update-in-progress", (laptop) => void (laptop.busy = "download")],
    ["stage-unavailable", (laptop) => void (laptop.target = undefined)],
    ["plan-open", (laptop) => void (laptop.planHolds = async () => true)],
    ["plan-open", (laptop) => void (laptop.planHolds = () => Promise.reject(new Error("store")))],
    ["recovery-unproved", (laptop) => void (laptop.recovery = () => Promise.reject(new Error()))],
    ["recovery-refused", (laptop) => void (laptop.recovery = async () => preflight(false))],
  ])("refuses with %s and cannot be installed anyway", async (guard, change) => {
    const f = fixture();
    change(f.laptop);
    expect((await f.readiness(handle))?.guard).toBe(guard);
    expect((await f.install(handle)).refusal?.guard).toBe("guards-expired");
    expect(f.log).toEqual([]);
  });

  it.each(["rolled-back", "blocked"] as const)(
    "never installs a build whose earlier install was %s",
    async (status) => {
      const f = fixture();
      const outcome = { status, fromVersion: "1", targetVersion: "2" };
      f.laptop.jones = { ...jones, outcome };
      expect((await f.readiness(handle))?.guard).toBe("failed-before");
      // The same outcome for another build says nothing about this one.
      f.laptop.jones = { ...jones, outcome: { ...outcome, targetVersion: "1" } };
      expect(await f.readiness(handle)).toBeUndefined();
    },
  );

  it("uses a proof once, for one stage, for under five minutes", async () => {
    const f = fixture();
    await f.readiness(handle);
    expect((await f.install("other")).refusal?.guard).toBe("guards-expired");
    expect((await f.install(handle)).refusal?.guard).toBe("guards-expired");

    await f.readiness(handle);
    f.laptop.now = 5 * MINUTE;
    expect((await f.install(handle)).refusal?.guard).toBe("guards-expired");

    await f.readiness(handle);
    f.laptop.now += 5 * MINUTE - 1;
    expect((await f.install(handle)).accepted).toBe(true);
    expect((await f.install(handle)).refusal?.guard).toBe("guards-expired");
  });

  it("repeats the momentary guards when it commits", async () => {
    const f = fixture();
    await f.readiness(handle);
    f.laptop.power = "Battery Power";
    expect((await f.install(handle)).refusal?.guard).toBe("on-battery");
    expect(f.log).toEqual([]);
  });

  it("does not install when the laptop cannot be kept awake", async () => {
    const f = fixture();
    await f.readiness(handle);
    f.laptop.holds = false;
    expect((await f.install(handle)).refusal?.guard).toBe("sleep-hold-unavailable");
    expect(f.log).toEqual([]);
  });

  it("replaces a failed stage only with a newer build that was never attempted", async () => {
    const f = fixture();
    expect(await f.replace(handle, [target.sourceSha])).toBeUndefined();
    expect(f.log).toEqual([`replace:true:${"d".repeat(40)}`]);
    f.log.length = 0;
    expect((await f.replace("other", []))?.guard).toBe("stage-unavailable");
    expect((await f.replace(handle, ["d".repeat(40)]))?.guard).toBe("already-attempted");
    for (const latest of [undefined, target.sourceSha]) {
      f.laptop.latest = latest;
      expect((await f.replace(handle, []))?.guard).toBe("already-attempted");
    }
    f.laptop.latest = "d".repeat(40);
    f.laptop.planHolds = async () => true;
    expect((await f.replace(handle, []))?.guard).toBe("plan-open");
    expect(f.log).toEqual([]);
  });

  it("drops an earlier proof and reports a replacement that broke off", async () => {
    const f = fixture();
    await f.readiness(handle);
    f.laptop.replaced = () => Promise.reject(new Error("The updater stopped."));
    expect((await f.replace(handle, []))?.guard).toBe("stage-kept");
    expect((await f.install(handle)).refusal?.guard).toBe("guards-expired");
  });

  it("lets the laptop sleep again when the install is refused", async () => {
    const f = fixture();
    await f.readiness(handle);
    f.laptop.accepted = false;
    expect((await f.install(handle)).accepted).toBe(false);
    expect(f.log).toEqual(["awake", installed, "released"]);
  });
});
