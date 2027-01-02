import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesRecoveryPreflight } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { describe, expect, it } from "vite-plus/test";
import type { RunCommand } from "./guards.ts";
import { createUnattendedInstall, type UnattendedController } from "./unattendedInstall.ts";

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
      recoveryPreflight: () => laptop.recovery(),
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

  it("lets the laptop sleep again when the install is refused", async () => {
    const f = fixture();
    await f.readiness(handle);
    f.laptop.accepted = false;
    expect((await f.install(handle)).accepted).toBe(false);
    expect(f.log).toEqual(["awake", installed, "released"]);
  });
});
