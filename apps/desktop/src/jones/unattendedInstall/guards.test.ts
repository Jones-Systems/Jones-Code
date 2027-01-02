// oxlint-disable effecttsgo/node-builtin-import -- The sleep hold is a plain child process, replaced here by an emitter.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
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
} from "./guards.ts";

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
