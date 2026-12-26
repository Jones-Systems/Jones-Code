// oxlint-disable effecttsgo/node-builtin-import -- Isolated native subprocess fixtures never contact a real service manager.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { completeConsumers } from "./Conformance.testkit.ts";
import { consumerDecision, nativeProcessIO, type Probe } from "./ConsumerProbe.ts";
import { nativeProcesses } from "./NativeObservations.ts";
import { policyIO } from "./LinuxInfrastructureEvidence.testkit.ts";
import { git } from "./Filesystem.ts";
import {
  cachedNativeServices,
  nativeServices,
  SERVICE_PROJECTION_REUSE_MS,
  type ServiceIO,
} from "./NativeConsumers.ts";

async function fixture(run: (value: { base: string }) => Promise<void>) {
  const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "native-observation-"));
  try {
    await run({ base });
  } finally {
    await NodeFSP.rm(base, { recursive: true, force: true });
  }
}

const launchdListing = (labels: readonly string[]) =>
  `domain = {\n\tservices = {${labels.map((label) => `\n\t\t0 0 ${label}`).join("")}\n\t}\n}\n`;
const serviceTarget = "/fixture/checkout";
const consumerService = `service = {\n working directory = ${serviceTarget}\n}\n`;
const outsideService = "service = {\n working directory = /outside\n}\n";

async function launchdSequence(
  steps: readonly (readonly [
    target: string,
    output: string | readonly string[] | number | Error,
  ])[],
) {
  const calls: string[][] = [];
  const result = await nativeServices(serviceTarget, "darwin", {
    uid: () => 501,
    command: async (file, args) => {
      const step = steps[calls.length];
      calls.push([file, ...args]);
      NodeAssert.ok(step, "unexpected launchd call");
      const output = step[1];
      if (output instanceof Error) throw output;
      if (typeof output === "number")
        throw Object.assign(new Error("controlled launchd exit"), { code: output });
      return typeof output === "string" ? output : launchdListing(output);
    },
  });
  NodeAssert.deepEqual(
    calls,
    steps.map(([target]) => ["/bin/launchctl", "print", target]),
  );
  return result;
}

export const nativeObservationCases: Record<string, () => Promise<void>> = {
  "native proc reads preserve UTF-8 across chunks and enforce the byte limit at EOF": async () =>
    fixture(async ({ base }) => {
      const path = NodePath.join(base, "cmdline");
      const splitCharacter = "x".repeat(16 * 1024 - 1) + "🚀\0tail";
      for (const text of [
        "",
        "x",
        "tool\0--root=/fixture/é\0",
        "x".repeat(16 * 1024),
        splitCharacter,
      ]) {
        await NodeFSP.writeFile(path, text);
        const size = Buffer.byteLength(text);
        NodeAssert.equal(await nativeProcessIO.read(path, 1024 * 1024), text);
        NodeAssert.equal(await nativeProcessIO.read(path, size), text);
        if (size > 0)
          await NodeAssert.rejects(nativeProcessIO.read(path, size - 1), {
            message: "bound_exceeded",
          });
      }
    }),
  "native Linux process adapter carries the captured anchor through ordinary observations and verification":
    async () => {
      const events: string[] = [];
      const result = await nativeProcesses(
        "/fixture",
        "linux",
        policyIO(undefined, {
          capture: async () => {
            events.push("capture");
            return {
              base: "/fixture/anchor",
              fd: 3,
              snapshot: "fixture",
              close: async () => {
                events.push("close");
              },
            };
          },
          readlink: async (path) => {
            NodeAssert.ok(path.startsWith("/fixture/anchor/"));
            events.push("readlink");
            throw Object.assign(Error(), { code: "EACCES" });
          },
          read: async (path) => {
            NodeAssert.ok(path.startsWith("/fixture/anchor/"));
            events.push("read");
            return "";
          },
          verifyInfrastructure: async (anchor) => {
            NodeAssert.equal(anchor.base, "/fixture/anchor");
            events.push("verify");
            return { kind: "verified", basisDigest: "a".repeat(64) };
          },
        }),
      );
      NodeAssert.equal(result.status, "partial");
      NodeAssert.equal(result.processPolicy?.effectiveStatus, "complete");
      NodeAssert.deepEqual(events, [
        "capture",
        "readlink",
        "readlink",
        "read",
        "read",
        "verify",
        "close",
      ]);
    },
  "loaded native service observations use bounded manager projections and retain unknown coverage":
    async () => {
      const calls: string[][] = [];
      const linux: ServiceIO = {
        uid: () => 501,
        command: async (_file, args) => {
          calls.push(args);
          return args.includes("list-units")
            ? "fixture.service loaded inactive dead Fixture\n"
            : "Id=fixture.service\nLoadState=loaded\nWorkingDirectory=/fixture/checkout\nRootDirectory=\nExecStart={ path=/outside/tool ; argv[]=/outside/tool ; }\nFragmentPath=\n";
        },
      };
      const result = await nativeServices("/fixture/checkout", "linux", linux);
      NodeAssert.equal(result.status, "complete");
      NodeAssert.deepEqual(result.paths, ["/fixture/checkout"]);
      NodeAssert.equal(
        calls.some((args) => args.some((a) => a.includes("Environment"))),
        false,
      );
      const darwin: ServiceIO = {
        uid: () => 501,
        command: async (_file, args) =>
          args[1]?.split("/").length === 2
            ? "domain = {\n\tservices = {\n\t\t0 0 fixture.service\n\t}\n}\n"
            : "fixture = {\n program = /outside/tool\n working directory = /fixture/checkout\n environment = {\n SECRET = never-returned\n }\n}\n",
      };
      const projected = await nativeServices("/fixture/checkout", "darwin", darwin);
      NodeAssert.equal(projected.status, "complete");
      NodeAssert.deepEqual(projected.paths, ["/fixture/checkout"]);
      NodeAssert.equal(JSON.stringify(projected).includes("never-returned"), false);
      const unavailable = await nativeServices("/fixture/checkout", "darwin", {
        ...darwin,
        command: async () => {
          throw Error("controlled manager unavailable");
        },
      });
      NodeAssert.equal(unavailable.status, "unavailable");
      NodeAssert.equal(unavailable.paths.length, 0);
    },
  "Darwin service coverage confirms vanished labels against a fresh listing": async () => {
    for (const [refreshed, code, expectedStatus, expectedReads] of [
      [["fixture.consumer"], 113, "complete", 2],
      [["fixture.consumer", "fixture.transient"], 113, "partial", 2],
      [["fixture.consumer", "fixture.new"], 113, "partial", 2],
      [["fixture.consumer"], 1, "partial", 1],
    ] as const) {
      let domainReads = 0;
      const result = await nativeServices("/fixture/checkout", "darwin", {
        uid: () => 501,
        command: async (_file, args) => {
          switch (args[1]) {
            case "user/501":
              return launchdListing(
                domainReads++ === 0 ? ["fixture.consumer", "fixture.transient"] : refreshed,
              );
            case "gui/501":
              return launchdListing([]);
            case "user/501/fixture.consumer":
              return "consumer = {\n working directory = /fixture/checkout\n}\n";
            case "user/501/fixture.transient":
              throw Object.assign(new Error("controlled launchd lookup failure"), { code });
            default:
              throw new Error("unexpected launchd target");
          }
        },
      });
      NodeAssert.equal(result.status, expectedStatus, JSON.stringify(result.limits));
      NodeAssert.equal(domainReads, expectedReads);
      NodeAssert.deepEqual(result.paths, ["/fixture/checkout"]);
    }
  },
  "Darwin service refresh detects a replacement definition under a surviving label": async () => {
    const result = await launchdSequence([
      ["user/501", ["first", "second", "consumer"]],
      ["user/501/first", 113],
      ["user/501/second", outsideService],
      ["user/501/consumer", outsideService],
      ["user/501", ["second", "consumer"]],
      ["user/501/second", 113],
      ["user/501/consumer", outsideService],
      ["user/501", ["consumer"]],
      ["user/501/consumer", consumerService],
    ]);
    NodeAssert.equal(result.status, "partial", JSON.stringify(result.limits));
    NodeAssert.deepEqual(result.paths, [serviceTarget]);
    NodeAssert.equal(
      result.limits[0],
      "launchd_user_survivor_read: launchd_service_definition_changed",
    );
  },
  "Darwin service coverage reconciles two successive disappearances and retains earlier path evidence":
    async () => {
      const result = await launchdSequence([
        ["user/501", ["first", "second", "survivor", "consumer"]],
        ["user/501/first", 113],
        ["user/501/second", outsideService],
        ["user/501/survivor", outsideService],
        ["user/501/consumer", consumerService],
        ["user/501", ["second", "survivor"]],
        ["user/501/second", 113],
        ["user/501/survivor", outsideService],
        ["user/501", ["survivor"]],
        ["user/501/survivor", outsideService],
        ["gui/501", ["first", "second"]],
        ["gui/501/first", 113],
        ["gui/501/second", outsideService],
        ["gui/501", ["second"]],
        ["gui/501/second", 113],
        ["gui/501", []],
      ]);
      NodeAssert.equal(result.status, "complete", JSON.stringify(result.limits));
      NodeAssert.deepEqual(result.paths, [serviceTarget]);
    },
  "Darwin service coverage holds when a label reappears after being dropped from a listing":
    async () => {
      const result = await launchdSequence([
        ["user/501", ["first", "second", "consumer"]],
        ["user/501/first", 113],
        ["user/501/second", outsideService],
        ["user/501/consumer", consumerService],
        ["user/501", ["second", "consumer"]],
        ["user/501/second", 113],
        ["user/501/consumer", consumerService],
        ["user/501", ["first", "consumer"]],
      ]);
      NodeAssert.equal(result.status, "partial");
      NodeAssert.equal(
        result.limits[0],
        "launchd_user_refresh_listing: launchd_service_inventory_changed",
      );
      NodeAssert.deepEqual(result.paths, [serviceTarget]);
    },
  "Darwin service coverage holds on domain-level 113 including during a refresh": async () => {
    const initial = await launchdSequence([
      ["user/501", []],
      ["gui/501", 113],
    ]);
    NodeAssert.equal(initial.status, "unavailable");
    NodeAssert.equal(initial.limits[0], "launchd_gui_initial_listing: launchd_readback_exit_113");
    const refreshed = await launchdSequence([
      ["user/501", ["consumer", "transient"]],
      ["user/501/consumer", consumerService],
      ["user/501/transient", 113],
      ["user/501", 113],
    ]);
    NodeAssert.equal(refreshed.status, "partial");
    NodeAssert.equal(
      refreshed.limits[0],
      "launchd_user_refresh_listing: launchd_readback_exit_113",
    );
    NodeAssert.deepEqual(refreshed.paths, [serviceTarget]);
  },
  "Darwin service coverage holds at the refresh cap without a third refresh listing": async () => {
    const result = await launchdSequence([
      ["user/501", []],
      ["gui/501", ["first", "second", "third", "consumer"]],
      ["gui/501/first", 113],
      ["gui/501/second", outsideService],
      ["gui/501/third", outsideService],
      ["gui/501/consumer", consumerService],
      ["gui/501", ["second", "third", "consumer"]],
      ["gui/501/second", 113],
      ["gui/501/third", outsideService],
      ["gui/501/consumer", consumerService],
      ["gui/501", ["third", "consumer"]],
      ["gui/501/third", 113],
      ["gui/501/consumer", consumerService],
    ]);
    NodeAssert.equal(result.status, "partial");
    NodeAssert.equal(result.limits[0], "launchd_gui_survivor_read: launchd_service_refresh_limit");
    NodeAssert.deepEqual(result.paths, [serviceTarget]);
  },
  "Darwin service coverage never reconciles a string exit code or a terminated read": async () => {
    for (const [failure, reason] of [
      [{ code: "113" }, "native_service_manager_readback_unavailable"],
      [{ code: 113, killed: true }, "launchd_readback_terminated"],
      [{ code: 113, signal: "SIGTERM" }, "launchd_readback_terminated"],
    ] as const) {
      const result = await launchdSequence([
        ["user/501", ["consumer", "transient"]],
        ["user/501/consumer", consumerService],
        ["user/501/transient", Object.assign(new Error("private service"), failure)],
      ]);
      NodeAssert.equal(result.status, "partial");
      NodeAssert.equal(result.limits[0], `launchd_user_service_read: ${reason}`);
      NodeAssert.deepEqual(result.paths, [serviceTarget]);
    }
  },
  "Darwin service coverage shares a deadline across user reconciliation and the GUI listing":
    async () => {
      const now = Object.getOwnPropertyDescriptor(performance, "now");
      let elapsed = 0;
      const reads: Array<[string | undefined, number]> = [];
      try {
        Object.defineProperty(performance, "now", { configurable: true, value: () => elapsed });
        const result = await nativeServices(serviceTarget, "darwin", {
          uid: () => 501,
          command: async (_file, args, remaining) => {
            reads.push([args[1], remaining]);
            switch (reads.length) {
              case 1:
                return launchdListing(["consumer", "transient"]);
              case 2:
                return consumerService;
              case 3:
                throw Object.assign(new Error("controlled launchd exit"), { code: 113 });
              case 4:
                elapsed = 4900;
                return launchdListing([]);
              case 5:
                elapsed = 5001;
                return launchdListing([]);
              default:
                throw new Error("unexpected launchd read");
            }
          },
        });
        NodeAssert.deepEqual(reads, [
          ["user/501", 5000],
          ["user/501/consumer", 5000],
          ["user/501/transient", 5000],
          ["user/501", 5000],
          ["gui/501", 100],
        ]);
        NodeAssert.equal(result.status, "partial");
        NodeAssert.equal(
          result.limits[0],
          "launchd_gui_initial_listing: native_service_probe_budget_exceeded",
        );
        NodeAssert.deepEqual(result.paths, [serviceTarget]);
      } finally {
        if (now) Object.defineProperty(performance, "now", now);
        else Reflect.deleteProperty(performance, "now");
      }
    },
  "Git subprocess boundary accepts fractional budgets and rejects expired budgets": async () =>
    fixture(async ({ base }) => {
      NodeAssert.match(
        (await git(base, ["--version"], 1499.745857000351)).toString(),
        /^git version /,
      );
      for (const budget of [0, -1, NaN, Infinity])
        await NodeAssert.rejects(() => git(base, ["--version"], budget));
    }),
  "native service subprocess boundary accepts fractional budgets and rejects expired budgets":
    async () =>
      fixture(async ({ base }) => {
        await NodeFSP.writeFile(NodePath.join(base, "systemctl"), "#!/bin/sh\nprintf ''\n", {
          mode: 0o700,
        });
        const path = process.env.PATH;
        const now = Object.getOwnPropertyDescriptor(performance, "now");
        let calls = 0;
        try {
          process.env.PATH = base;
          Object.defineProperty(performance, "now", {
            configurable: true,
            value: () => (calls++ === 0 ? 0 : 3500.254142999649),
          });
          const result = await nativeServices("/fixture/checkout", "linux");
          NodeAssert.equal(result.status, "complete", JSON.stringify(result.limits));
          NodeAssert.deepEqual(result.paths, []);
          calls = 0;
          Object.defineProperty(performance, "now", {
            configurable: true,
            value: () => (calls++ === 0 ? 0 : 5001),
          });
          const expired = await nativeServices("/fixture/checkout", "linux");
          NodeAssert.equal(expired.status, "unavailable");
          NodeAssert.equal(expired.limits[0], "native_service_probe_budget_exceeded");
        } finally {
          if (path === undefined) delete process.env.PATH;
          else process.env.PATH = path;
          if (now) Object.defineProperty(performance, "now", now);
          else Reflect.deleteProperty(performance, "now");
        }
      }),
  "Linux native services distinguish absent placeholders from consumers and failed observations":
    async () => {
      const projection = (state: string, directory = "", id = "fixture.service") =>
        `Id=${id}\nLoadState=${state}\nWorkingDirectory=${directory}\nRootDirectory=\nExecStart=\nFragmentPath=\n`;
      const absent = projection("not-found").replace("ExecStart=\n", "");
      for (const [listed, shown, expectedStatus, expectedPaths] of [
        ["loaded", projection("loaded", "/fixture/checkout"), "complete", ["/fixture/checkout"]],
        ["loaded", projection("loaded", "/outside"), "complete", []],
        ["not-found", projection("not-found"), "complete", []],
        ["not-found", absent, "complete", []],
        ["not-found", absent + "ExecStart=/tool\n", "unavailable", []],
        ["not-found", absent.replace("RootDirectory=", "RootDirectory=/root"), "unavailable", []],
        ["not-found", absent.replace("FragmentPath=", "FragmentPath=/unit"), "unavailable", []],
        [
          "not-found",
          absent.replace("WorkingDirectory=", "WorkingDirectory=/dir"),
          "unavailable",
          [],
        ],
        ["not-found", absent.replace("RootDirectory=\n", ""), "unavailable", []],
        ["not-found", absent + "Unexpected=\n", "unavailable", []],
        ["not-found", absent + "ExecStart\n", "unavailable", []],
        ["not-found", absent + "FragmentPath=\n", "unavailable", []],
        ["loaded", projection("loaded").replace("ExecStart=\n", ""), "unavailable", []],
        ["loaded", projection("not-found"), "unavailable", []],
        ["not-found", projection("loaded"), "unavailable", []],
        ["not-found", projection("not-found", "/fixture/checkout"), "unavailable", []],
        [
          "not-found",
          projection("not-found").replace("FragmentPath=", "FragmentPath= "),
          "unavailable",
          [],
        ],
        ["not-found", projection("not-found", "", "other.service"), "unavailable", []],
        ["not-found", "LoadState=not-found\n", "unavailable", []],
        ["loaded", projection("loaded") + "LoadState=not-found\n", "unavailable", []],
        ["error", projection("error"), "unavailable", []],
        ["loaded", null, "unavailable", []],
      ] as const) {
        const result = await nativeServices("/fixture/checkout", "linux", {
          uid: () => 501,
          command: async (_file, args) => {
            if (args.includes("list-units"))
              return `fixture.service ${listed} inactive dead Fixture\n`;
            if (shown === null) throw Error("controlled manager read failure");
            return shown;
          },
        });
        NodeAssert.equal(result.status, expectedStatus, `${listed}: ${shown}`);
        NodeAssert.deepEqual(result.paths, expectedPaths);
      }
      const calls: string[][] = [];
      const services = cachedNativeServices("linux", {
        now: () => 1234,
        uid: () => 501,
        command: async (_file, args) => {
          calls.push(args);
          if (args.includes("list-units"))
            return "absent.service not-found inactive dead Absent\nfixture.service loaded inactive dead Fixture\n";
          return (
            "WorkingDirectory=\nRootDirectory=\nId=absent.service\nLoadState=not-found\nFragmentPath=\n\n" +
            projection("loaded", serviceTarget)
          );
        },
      });
      const mixed = await services(serviceTarget);
      NodeAssert.equal(mixed.status, "complete");
      NodeAssert.deepEqual(mixed.paths, [serviceTarget]);
      NodeAssert.deepEqual((await services("/other")).paths, []);
      NodeAssert.equal(calls.length, 2);
      NodeAssert.deepEqual(calls[1], [
        "--user",
        "show",
        "--no-pager",
        "--property=Id,LoadState,WorkingDirectory,RootDirectory,ExecStart,FragmentPath",
        "--",
        "absent.service",
        "fixture.service",
      ]);
      const failed = await nativeServices("/fixture/checkout", "linux", {
        uid: () => 501,
        command: async () => {
          throw Error("controlled enumeration failure");
        },
      });
      NodeAssert.equal(failed.status, "unavailable");
    },
  "Linux service batches cover each requested unit exactly once and reject incomplete evidence":
    async () => {
      const units = Array.from({ length: 51 }, (_, i) => `fixture-${i}.service`);
      const batches: string[][] = [];
      const loaded = (id: string) => {
        const dir = id === units.at(-1) ? serviceTarget : "/outside";
        return `Id=${id}\nLoadState=loaded\nWorkingDirectory=${dir}\nRootDirectory=\nExecStart=\nFragmentPath=\n`;
      };
      const io: ServiceIO = {
        uid: () => 501,
        command: async (_file, args) => {
          if (args.includes("list-units"))
            return units.map((id) => `${id} loaded active running Fixture\n`).join("");
          const batch = args.slice(args.indexOf("--") + 1);
          batches.push(batch);
          return batch.map(loaded).join("\n");
        },
      };
      const result = await nativeServices(serviceTarget, "linux", io);
      NodeAssert.equal(result.status, "complete");
      NodeAssert.deepEqual(result.paths, [serviceTarget]);
      NodeAssert.deepEqual(batches, [units.slice(0, 50), units.slice(50)]);
      const [first, second] = ["one.service", "two.service"];
      for (const blocks of [[first], [first, first], [second, first], [first, second, first]]) {
        const incomplete = await nativeServices(serviceTarget, "linux", {
          uid: () => 501,
          command: async (_file, args) =>
            args.includes("list-units")
              ? `${first} loaded\n${second} loaded\n`
              : blocks.map(loaded).join("\n"),
        });
        NodeAssert.notEqual(incomplete.status, "complete");
        NodeAssert.equal(incomplete.limits[0], "native_service_projection_malformed");
      }
    },
  "Linux service batches reject truncated final properties and evict failed captures": async () => {
    const prefix =
      "Id=other.service\nLoadState=loaded\nWorkingDirectory=\nRootDirectory=\nExecStart=\nFragmentPath=\n\n" +
      "Id=running.service\nLoadState=loaded\nWorkingDirectory=\nRootDirectory=\nExecStart=\nFragmentPath=";
    const valid = `${prefix}${serviceTarget}/running.service\n`;
    const now = 1234;
    const decide = (services: Probe) =>
      consumerDecision(serviceTarget, { ...completeConsumers(now), services }, now);
    for (const malformed of [prefix, prefix + "/fixture/chec", valid + "\n"]) {
      let output = malformed;
      const io: ServiceIO = {
        now: () => now,
        uid: () => 501,
        command: async (_file, args) =>
          args.includes("list-units") ? "other.service loaded\nrunning.service loaded\n" : output,
      };
      const cached = cachedNativeServices("linux", io);
      const fresh = await nativeServices(serviceTarget, "linux", io, "/fixture/admin");
      for (const probe of [fresh, await cached(serviceTarget)]) {
        NodeAssert.notEqual(probe.status, "complete");
        NodeAssert.equal(probe.limits[0], "native_service_projection_malformed");
        NodeAssert.deepEqual(decide(probe).unknown, ["consumer_evidence_unavailable"]);
      }
      output = valid;
      const recovered = await cached(serviceTarget);
      NodeAssert.equal(recovered.status, "complete");
      NodeAssert.deepEqual(decide(recovered).holds, ["active_consumer"]);
    }
  },
  "service projection is captured once across targets and expires": async () => {
    let clock = 1_000_000,
      calls = 0,
      fail = false;
    const io: ServiceIO = {
      now: () => clock,
      uid: () => 501,
      command: async (_file, args) => {
        calls++;
        if (fail) throw Error("controlled manager unavailable");
        return args[1]?.split("/").length === 2
          ? "domain = {\n\tservices = {\n\t\t0 0 fixture.one\n\t\t0 0 fixture.two\n\t}\n}\n"
          : args[1]?.endsWith("fixture.one")
            ? "one = {\n working directory = /fixture/first\n}\n"
            : "two = {\n arguments = {\n /outside/tool\n --root=/fixture/second/src\n }\n}\n";
      },
    };
    const services = cachedNativeServices("darwin", io);
    const first = await services("/fixture/first");
    // Two domains, each listing two labels: six manager reads per capture.
    NodeAssert.equal(calls, 6);
    NodeAssert.equal(first.status, "complete");
    NodeAssert.equal(first.observedAt, 1_000_000);
    NodeAssert.deepEqual(first.paths, ["/fixture/first"]);
    clock += SERVICE_PROJECTION_REUSE_MS - 1;
    const [second, third] = await Promise.all([
      services("/fixture/second"),
      services("/fixture/third"),
    ]);
    NodeAssert.equal(calls, 6);
    // Reused evidence keeps its capture time, so consumer staleness still applies to it.
    NodeAssert.equal(second.observedAt, 1_000_000);
    NodeAssert.deepEqual(second.paths, ["/fixture/second"]);
    NodeAssert.deepEqual(third.paths, []);
    NodeAssert.equal(third.status, "complete");
    clock += 1;
    const expired = await services("/fixture/first");
    NodeAssert.equal(calls, 12);
    NodeAssert.equal(expired.observedAt, 1_000_000 + SERVICE_PROJECTION_REUSE_MS);
    // A clock moving backwards never reuses a capture.
    clock -= 1;
    await services("/fixture/first");
    NodeAssert.equal(calls, 18);
    // Failed captures are reported and never reused.
    clock += 60_000;
    fail = true;
    const failed = await services("/fixture/first");
    NodeAssert.equal(failed.status, "unavailable");
    NodeAssert.deepEqual(failed.paths, []);
    fail = false;
    const recovered = await services("/fixture/first");
    NodeAssert.equal(recovered.status, "complete");
    NodeAssert.deepEqual(recovered.paths, ["/fixture/first"]);
    NodeAssert.equal(calls, 25);
  },
};

// Real host observations: run only on the platform whose native tools they exercise.
export const darwinNativeObservationCases: Record<string, () => Promise<void>> = {
  "native Darwin process probe is complete and detects a child cwd": async () =>
    fixture(async ({ base }) => {
      const target = await NodeFSP.realpath(base);
      // The child execs into sleep without reaping its short-lived child, leaving a same-user
      // zombie: lsof reports nothing for it, yet signal 0 still finds its PID.
      const child = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", "/usr/bin/true & exec /bin/sleep 30"],
        {
          cwd: target,
          stdio: "ignore",
        },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve);
          child.once("error", reject);
        });
        const zombie = () =>
          new Promise<boolean>((resolve, reject) =>
            NodeChildProcess.execFile(
              "/bin/ps",
              ["-axo", "ppid=,stat="],
              { encoding: "utf8" },
              (error, stdout) =>
                error
                  ? reject(error)
                  : resolve(
                      stdout
                        .split("\n")
                        .map((row) => row.trim().split(/\s+/))
                        .some(
                          ([ppid, state]) => ppid === String(child.pid) && state?.startsWith("Z"),
                        ),
                    ),
            ),
          );
        // Each readback is one awaited ps run; the milestone is the observed zombie state.
        let readbacks = 0;
        while (!(await zombie())) NodeAssert.ok(++readbacks < 200, "fixture zombie did not appear");
        const probe = await nativeProcesses(target, "darwin");
        NodeAssert.equal(probe.status, "complete", JSON.stringify(probe.limits));
        NodeAssert.deepEqual(probe.paths, [target]);
        const clear = await nativeProcesses(NodePath.join(target, "absent"), "darwin");
        NodeAssert.equal(clear.status, "complete", JSON.stringify(clear.limits));
        NodeAssert.deepEqual(clear.paths, []);
      } finally {
        // Only the captured spawn PID of this fixture's own child is signalled.
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise((resolve) => child.once("exit", resolve));
          child.kill();
          await exited;
        }
      }
    }),
};
