import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runningLauncherVersion, runServicePreflight } from "../../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../../cloud/serviceProtocol.ts";
import { rollsBackQualified } from "./qualifiedRollback.ts";

const launcher = {
  protocol: SERVICE_LAUNCHER_PROTOCOL,
  childVersion: "0.1.16-preview.20261223.1.1",
  qualifiedUpdatesProtocol: 1,
  qualifiedRecoveryProtocol: 1,
} as const;
const { qualifiedRecoveryProtocol: _, ...withoutRecovery } = launcher;
const preview = "0.1.17-preview.20261224.1.1";

it.each([
  ["a Jones preview under a qualified launcher", launcher, 4, preview, true],
  ["a target outside the qualified flow", launcher, 4, "0.1.17-nightly.20261224.1", false],
  ["a legacy launcher protocol", launcher, 3, preview, false],
  ["a launcher without qualified recovery", withoutRecovery, 4, preview, false],
])("%s", (_name, context, launcherProtocol, targetVersion, expected) => {
  expect(rollsBackQualified({ launcher: context, launcherProtocol, targetVersion })).toBe(expected);
});

const oldLauncher = "0.1.0-preview.20261022.39847547090.1";
const server = "0.1.16-preview.20261223.51465855071.1";
const runtime = (version: string) => `/Users/me/.t3/runtime/versions/${version}`;
const image = (root: string) => `${root}/Jones Code.app/Contents/MacOS/Jones Code`;
const appCommand = (root: string, command: string, scriptRoot = root) =>
  `${image(root)} ${scriptRoot}/Jones Code.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs ${command}`;

/** Answers `ps` and `lsof` as macOS does for a launcher, its server and this process. */
const macProcesses = (input: {
  readonly launcher: string;
  readonly images: ReadonlyArray<string>;
  readonly inode?: string;
  readonly printsVersion?: string;
}) =>
  ChildProcessSpawner.make((command) => {
    const line = command._tag === "StandardCommand" ? [command.command, ...command.args] : [];
    const asksFor = (...words: ReadonlyArray<string>) => words.every((word) => line.includes(word));
    const output = asksFor("/usr/sbin/lsof")
      ? ["p871", ...input.images.flatMap((name) => ["ftxt", `i${input.inode ?? "1"}`, `n${name}`])]
      : asksFor("ppid=", String(process.ppid))
        ? ["  871"]
        : asksFor("command=", String(process.ppid))
          ? [appCommand(runtime(server), "serve")]
          : asksFor("command=", "871")
            ? [input.launcher]
            : [`t3 v${input.printsVersion ?? ""}`];
    const stdout = Stream.encodeText(Stream.make(`${output.join("\n")}\n`));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

const askMac = (input: Parameters<typeof macProcesses>[0]) =>
  runningLauncherVersion.pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, macProcesses(input)),
  );

it.layer(NodeServices.layer)("the running launcher of a Jones Mac server", (it) => {
  const copy = "/Users/me/.t3/runtime/service-launcher";
  const frameworks = `${runtime(oldLauncher)}/Jones Code.app/Contents/Frameworks/Mantle.framework/Mantle`;
  it.effect.each([
    [
      "started from its own runtime",
      appCommand(runtime(oldLauncher), "__service-launcher"),
      [image(runtime(oldLauncher)), frameworks],
      oldLauncher,
    ],
    [
      "started from the launch agent's copy, whose app is a link",
      appCommand(copy, "__service-launcher"),
      [image(runtime(oldLauncher))],
      oldLauncher,
    ],
    [
      "that runs another runtime's app than its command names",
      appCommand(runtime(oldLauncher), "__service-launcher"),
      [image(runtime(server))],
      null,
    ],
    [
      "that runs another runtime's script",
      appCommand(runtime(server), "__service-launcher", runtime(oldLauncher)),
      [image(runtime(server))],
      null,
    ],
    ["whose files cannot be listed", appCommand(runtime(server), "__service-launcher"), [], null],
    [
      "outside a runtime",
      appCommand("/Applications", "__service-launcher"),
      [image("/Applications")],
      null,
    ],
  ] as const)("%s", ([, command, images, expected]) =>
    Effect.gen(function* () {
      expect(yield* askMac({ launcher: command, images })).toBe(expected);
    }),
  );

  // Jones keeps upstream's copy in runtime/service-launcher, not runtime/launcher.
  it.effect("reads a self-contained copy by asking it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const program = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "jones-launcher-version-" }),
        "runtime/service-launcher/t3",
      );
      yield* fs.makeDirectory(path.dirname(program), { recursive: true });
      yield* fs.writeFileString(program, "");
      const inode = String(Option.getOrThrow((yield* fs.stat(program)).ino));
      expect(
        yield* askMac({
          launcher: `${program} __service-launcher`,
          images: [program],
          inode,
          printsVersion: preview,
        }),
      ).toBe(preview);
    }).pipe(Effect.scoped),
  );
});

const refusal = (trial: object, version = preview) => {
  const result = runServicePreflight({
    databasePath: "/missing/statev2.sqlite",
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    version,
    trial: { updateCommand: "t3 update --yes", cacheBytes: 0, ...trial },
  });
  return result.status === "blocked" ? result.reason : result.status;
};

it.each([
  ["an old launcher", { runningLauncherVersion: oldLauncher }, `t3@${oldLauncher}`],
  ["an unknown launcher", { runningLauncherVersion: null }, "Could not verify"],
  [
    "a launcher that ran out of time",
    {
      lastUpdate: {
        id: "update-1",
        fromVersion: server,
        targetVersion: preview,
        status: "rolled-back",
        reason: "prepared-timeout",
      },
    },
    "was not ready in time",
  ],
])("a Jones build refused under %s says how to refresh that service", (_name, trial, lead) => {
  for (const [serviceUnit, name] of [
    ["com.t3tools.t3code.service.plist", "`com.t3tools.t3code.service`"],
    ["host-tooling-t3.service", "`host-tooling-t3.service`"],
    [undefined, "this server"],
  ]) {
    const reason = refusal({ ...trial, serviceUnit });
    expect(reason).toContain(lead);
    expect(reason).toContain("Nothing was stopped or changed.");
    expect(reason).toContain(`launcher of ${name} to ${preview}`);
    expect(reason).toContain("docs/operations/persistent-hosts.md");
    // Steps for upstream's service name and release source do not work here.
    expect(reason).not.toMatch(/launchctl|systemctl|t3 update --yes/);
  }
});

it("keeps upstream's steps for its own builds, and accepts a launcher that is new enough", () => {
  const upstream = refusal({ runningLauncherVersion: oldLauncher }, "0.1.17-nightly.20261224.1");
  expect(upstream).toContain("Update manually on the server; nothing was changed.");
  expect(upstream).toContain("update-refused-old-service-launcher");
  expect(refusal({ runningLauncherVersion: preview })).toBe("ready");
});
