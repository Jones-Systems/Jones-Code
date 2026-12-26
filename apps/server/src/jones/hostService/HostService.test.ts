/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { readServiceEnv } from "../../cli/service.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fixture provenance hashes must match the staged executable bytes.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../../package.json" with { type: "json" };
import * as BootService from "../../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../../cloud/serviceProtocol.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as HostServiceConfig from "./HostServiceConfig.ts";
import * as HostService from "./HostService.ts";

vi.mock("../../../package.json", async (importOriginal) => {
  const original = await importOriginal<{ default: { version: string } }>();
  return { default: { ...original.default, version: "0.0.45-preview.20261008.101.1" } };
});

afterEach(() => vi.restoreAllMocks());
const baseDir = "/task-owned/jones-host";
const claim = { schema: 1, port: 4321, tailscaleServePort: 8443 } as const;
const configJsonText = Schema.encodeSync(
  Schema.fromJsonString(HostServiceConfig.HostServiceConfigData),
);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const exact = JSON.stringify({
  TCP: { "8443": { HTTPS: true } },
  Web: { "host:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4321" } } } },
});
const encode = (text: string) => new TextEncoder().encode(text);
const output = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

function fixture(
  options: {
    readonly serveReads?: ReadonlyArray<string>;
    readonly offFails?: boolean;
    readonly busy?: boolean;
    readonly linger?: string;
    readonly platform?: "linux" | "darwin";
    readonly foreignBase?: string;
    readonly foreground?: boolean;
    readonly processStartTime?: string;
    readonly runtimeStartedAt?: string;
    readonly unverified?: boolean;
    readonly initiallyInstalled?: boolean;
    readonly initiallyCurrent?: boolean;
    readonly unreadableState?: boolean;
  } = {},
) {
  const files = new Map<string, string>();
  const commands: string[][] = [];
  const descriptorRequests: string[] = [];
  const writes: string[] = [];
  const installs: Array<{ readonly start?: boolean }> = [];
  let persisted: HostServiceConfig.HostServiceConfigData = claim;
  files.set(`${baseDir}/jones/host-service.json`, JSON.stringify(claim));
  let installed = options.initiallyInstalled ?? true;
  let current = options.initiallyCurrent ?? installed;
  let serveRead = 0;
  const platform = options.platform ?? "linux";
  const entry = "synthetic Jones executable";
  const versionDir = `${baseDir}/runtime/versions/${packageJson.version}`;
  files.set(`${versionDir}/t3`, entry);
  files.set(`${versionDir}/.install-complete`, packageJson.version);
  if (!options.unverified)
    files.set(
      `${versionDir}/.jones-provenance.json`,
      JSON.stringify({
        schema: 1,
        repository: "Jones-Systems/Jones-Code",
        source: "a".repeat(40),
        version: packageJson.version,
        platform,
        architecture: platform === "darwin" ? "arm64" : "x64",
        artifact: `t3-${packageJson.version}-${platform}-${platform === "darwin" ? "arm64" : "x64"}.tar.gz`,
        sha256: "b".repeat(64),
        entrySha256: NodeCrypto.createHash("sha256").update(entry).digest("hex"),
      }),
    );
  if (options.foreground)
    files.set(
      `${baseDir}/userdata/server-runtime.json`,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        port: 4321,
        host: "127.0.0.1",
        origin: "http://127.0.0.1:4321",
        startedAt: options.runtimeStartedAt ?? "2026-10-07T00:00:00Z",
        serviceManaged: false,
      }),
    );
  const read = (name: string) =>
    options.unreadableState && name === `${baseDir}/runtime/service-state.json`
      ? Effect.fail(
          PlatformError.systemError({
            module: "FileSystem",
            method: "readFileString",
            _tag: "PermissionDenied",
            pathOrDescriptor: name,
          }),
        )
      : files.has(name)
        ? Effect.succeed(files.get(name)!)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "readFileString",
              _tag: "NotFound",
              pathOrDescriptor: name,
            }),
          );
  const fs = FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    readFileString: read,
    readFile: (name) => read(name).pipe(Effect.map(encode)),
    exists: (name) => Effect.succeed(files.has(name)),
    writeFileString: (name, text) =>
      Effect.sync(() => {
        writes.push(name);
        files.set(name, text);
      }),
  });
  const configLayer = Layer.succeed(
    HostServiceConfig.HostServiceConfig,
    HostServiceConfig.HostServiceConfig.of({
      read: () => Effect.succeedSome(persisted),
      write: (_base, data) =>
        Effect.sync(() => {
          writes.push("host-service.json");
          persisted = data;
          files.set(`${baseDir}/jones/host-service.json`, configJsonText(data));
        }),
    }),
  );
  const boot = BootService.BootService.of({
    status: Effect.sync(() => ({
      supported: true,
      installed,
      current,
      ...(installed
        ? {
            installedVersion: packageJson.version,
            installedBaseDir: options.foreignBase ?? baseDir,
          }
        : {}),
      unitPath: "/task-owned/user/jones-code.service",
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
    })),
    install: (input) =>
      Effect.sync(() => {
        installed = true;
        current = true;
        installs.push(input ?? {});
        return {
          baseDir,
          unitPath: "/task-owned/user/jones-code.service",
          logPath: `${baseDir}/userdata/logs/boot-service.log`,
          program: [`${versionDir}/t3`, "__service-launcher"],
        };
      }),
    restart: Effect.succeed("skipped"),
    withStopped: (operation) => operation,
    uninstall: Effect.succeed(false),
  });
  vi.spyOn(BootService, "layer").mockReturnValue(Layer.succeed(BootService.BootService, boot));
  const spawner = ChildProcessSpawner.make((command) => {
    const args = [...(command as unknown as { args: ReadonlyArray<string> }).args];
    commands.push(args);
    const statusRead = args.join(" ") === "serve status --json";
    const off = args.includes("off");
    const stdout = statusRead
      ? (options.serveReads?.[serveRead++] ?? "{}")
      : '{"Self":{"DNSName":"host.tail.ts.net."}}';
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(off && options.offFails ? 1 : 0)),
        exitStatus: Effect.map(
          Effect.succeed(ChildProcessSpawner.ExitCode(off && options.offFails ? 1 : 0)),
          (code) => ({ _tag: "Exited" as const, code }),
        ),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const dependencies = Layer.mergeAll(
    configLayer,
    Layer.succeed(FileSystem.FileSystem, fs),
    Path.layer,
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Architecture, platform === "darwin" ? "arm64" : "x64"),
    Layer.succeed(HostProcess.UserId, 1000),
    Layer.succeed(
      Net.NetService,
      Net.NetService.of({
        isPortAvailableOnLoopback: () => Effect.succeed(!options.busy),
        canListenOnHost: () => Effect.succeed(!options.busy),
        probeListenOnHost: () => Effect.succeed(!options.busy),
        hasListenerOnHost: () => Effect.succeed(options.busy === true),
        reserveLoopbackPort: () => Effect.succeed(4321),
        findAvailablePort: () => Effect.succeed(4321),
      }),
    ),
    Layer.succeed(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.sync(() => {
            commands.push([input.command, ...input.args]);
            return output(
              input.args[0] === "--version"
                ? `t3 v${packageJson.version}\n`
                : input.command === "ps"
                  ? (options.processStartTime ?? "Tue Oct  6 23:59:55 2026")
                  : input.command === "loginctl"
                    ? (options.linger ?? "yes")
                    : input.command === "stat"
                      ? "root"
                      : input.command === "pmset"
                        ? "AC Power:\n sleep 0\n disksleep 10\n"
                        : input.command === "defaults"
                          ? "synthetic-user"
                          : "state = running\npid = 42",
            );
          }),
      }),
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          descriptorRequests.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 503 }));
        }),
      ),
    ),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: "/task-owned/user" } })),
  );
  return {
    files,
    dependencies,
    commands,
    descriptorRequests,
    writes,
    installs,
    layer: HostService.layer.pipe(Layer.provide(dependencies)),
  };
}

it.effect("dry-run produces a bounded effect plan with no writes or process calls", () =>
  Effect.gen(function* () {
    const f = fixture();
    const result = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321, dryRun: true }),
    ).pipe(Effect.provide(f.layer));
    expect(result.state).toBe("dry-run");
    expect(result.plan.nextStep).toContain("--tailscale-serve-port 8443");
    expect(f.writes).toEqual([]);
    expect(f.commands).toEqual([]);
  }),
);

it.effect.each([
  [{ foreignBase: "/another-base" }, "different or unknown base"],
  [{ foreground: true }, "not owned"],
  [{ busy: true }, "busy"],
  [{ linger: "no" }, "lingering is disabled"],
  [{ unverified: true }, "Operation failed"],
  [{ serveReads: [exact.replace("4321", "9000")] }, "conflicting mapping"],
] as const)("setup refuses preflight %j without config or unit writes", ([options, reason]) =>
  Effect.gen(function* () {
    const f = fixture(options);
    const error = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer), Effect.flip);
    expect(error.message).toContain(reason);
    expect(f.writes).toEqual([]);
    expect(f.installs).toEqual([]);
    expect(f.commands.some((args) => args.includes("off") || args.includes("--bg"))).toBe(false);
  }),
);

it.effect("rejects recycled runtime PIDs before descriptor readback or setup", () =>
  Effect.gen(function* () {
    const f = fixture({
      foreground: true,
      initiallyInstalled: false,
      runtimeStartedAt: "2026-10-07T00:00:00.100Z",
      processStartTime: "Wed Oct  7 00:00:01 2026",
    });
    yield* Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const status = yield* service.status({ baseDir });
      expect(status.runtime).toBe("stopped");
      expect(f.descriptorRequests.some((url) => url.startsWith("http://127.0.0.1:4321"))).toBe(
        false,
      );
      yield* service.setup({ baseDir, port: 4321 });
      expect(f.installs).toEqual([{ start: true }]);
    }).pipe(Effect.provide(f.layer));
  }),
);

it.effect.each(["", "Wed Oct  7 00:00:00 2026"])(
  "reports a live PID with unavailable or ambiguous start time %j as unknown",
  (processStartTime) =>
    Effect.gen(function* () {
      const f = fixture({ foreground: true, processStartTime });
      const status = yield* Effect.flatMap(HostService.HostService, (service) =>
        service.status({ baseDir }),
      ).pipe(Effect.provide(f.layer));
      expect(status.runtime).toBe("unknown");
      expect(f.descriptorRequests.some((url) => url.startsWith("http://127.0.0.1:4321"))).toBe(
        false,
      );
    }),
);

it.effect("status is read-only and reports failed probes as unknown", () =>
  Effect.gen(function* () {
    const f = fixture({ unverified: true, serveReads: ["{broken"] });
    const result = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.status({ baseDir }),
    ).pipe(Effect.provide(f.layer));
    expect(result.provenance).toBe("unverified");
    expect(result.serve).toMatchObject({ _tag: "unknown", reason: "decode-failed" });
    expect(result.serveEndpoint).toMatchObject({
      environmentMatch: "unknown",
      scope: "host-side-only",
    });
    expect(result.foreignUpstreamUnit).toEqual({ present: false, managed: false });
    expect(f.writes).toEqual([]);
    expect(f.installs).toEqual([]);
  }),
);

it.effect(
  "setup preserves unknown Serve state as a warning and reads back a verified install",
  () =>
    Effect.gen(function* () {
      const f = fixture({ serveReads: ["{bad", "{}"], initiallyInstalled: false, linger: "no" });
      const result = yield* Effect.flatMap(HostService.HostService, (service) =>
        service.setup({ baseDir, port: 4321, allowLingerEnable: true }),
      ).pipe(Effect.provide(f.layer));
      expect(result.state).toBe("installed");
      expect(result.warnings).toHaveLength(1);
      expect(result.status?.provenance).toBe("verified");
      expect(f.installs).toEqual([{ start: true }]);
      expect(f.writes).toEqual(["host-service.json", `${baseDir}/service.env`]);
      expect(f.files.get(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      expect(f.commands.some((args) => args.includes("off") || args.includes("--bg"))).toBe(false);
    }),
);

it.effect("Mac without a GUI login installs without bootstrap and reports awaiting login", () =>
  Effect.gen(function* () {
    const f = fixture({ platform: "darwin", initiallyInstalled: false });
    const result = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer));
    expect(result.state).toBe("installed-awaiting-gui-login");
    expect(f.installs).toEqual([{ start: false }]);
    expect(f.files.get(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
    expect(result.status?.mac).toMatchObject({
      consoleUser: "gui-login-required",
      autoLogin: "yes",
      sleep: { "AC Power": 0 },
    });
    const statusJson = yield* encodeUnknownJson(result.status);
    expect(statusJson).not.toContain("synthetic-user");
    expect(f.commands.some((args) => args.includes("bootstrap"))).toBe(false);
  }),
);

it.effect.each([
  "T3CODE_LAN=true\n",
  "T3CODE_LAN=false\n",
  "T3CODE_HOST=::\n",
  "T3CODE_LAN=true\nT3CODE_HOST=127.0.0.2\n",
  "T3CODE_LAN=\n",
  "T3CODE_HOST=\n",
])("new-service setup preserves explicit file bind configuration %j", (contents) =>
  Effect.gen(function* () {
    const f = fixture({ initiallyInstalled: false });
    f.files.set(`${baseDir}/service.env`, contents);
    yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer));
    expect(f.files.get(`${baseDir}/service.env`)).toBe(contents);
    expect(f.writes).toEqual(["host-service.json"]);
    expect(f.installs).toEqual([{ start: true }]);
  }),
);

it.effect.each(['OTHER="first\nT3CODE_LAN=note\nlast"', "OTHER=retained\n\n\n", "OTHER=retained"])(
  "missing loopback default preserves all unrelated bytes %j",
  (contents) =>
    Effect.gen(function* () {
      const f = fixture({ initiallyInstalled: false });
      f.files.set(`${baseDir}/service.env`, contents);
      yield* Effect.flatMap(HostService.HostService, (service) =>
        service.setup({ baseDir, port: 4321 }),
      ).pipe(Effect.provide(f.layer));
      const expected = `${contents}${contents.endsWith("\n") ? "" : "\n"}T3CODE_LAN=false\n`;
      expect(f.files.get(`${baseDir}/service.env`)).toBe(expected);
      const parsed = yield* readServiceEnv(baseDir).pipe(Effect.provide(f.dependencies));
      expect(parsed.entries.T3CODE_LAN).toBe("false");
      expect(parsed.entries.OTHER).toBe(
        contents.startsWith('OTHER="') ? "first\nT3CODE_LAN=note\nlast" : "retained",
      );
      expect(f.writes).toEqual(["host-service.json", `${baseDir}/service.env`]);
      yield* Effect.flatMap(HostService.HostService, (service) =>
        service.setup({ baseDir, port: 4321 }),
      ).pipe(Effect.provide(f.layer));
      expect(f.files.get(`${baseDir}/service.env`)).toBe(expected);
      expect(f.writes).toEqual([
        "host-service.json",
        `${baseDir}/service.env`,
        "host-service.json",
      ]);
      expect(f.installs).toEqual([{ start: true }]);
    }),
);

it.effect.each([
  { current: true, contents: undefined },
  { current: false, contents: undefined },
  { current: true, contents: "OTHER=retained\n\n" },
  { current: false, contents: "OTHER=retained\n\n" },
])("installed service never seeds a loopback default %j", ({ current, contents }) =>
  Effect.gen(function* () {
    const f = fixture({ initiallyInstalled: true, initiallyCurrent: current });
    if (contents !== undefined) f.files.set(`${baseDir}/service.env`, contents);
    yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer));
    expect(f.files.get(`${baseDir}/service.env`)).toBe(contents);
    expect(f.writes).toEqual(["host-service.json"]);
    expect(f.installs).toEqual(current ? [] : [{ start: true }]);
  }),
);

it.effect.each([
  [{ foreground: true }, "not owned"],
  [{ busy: true }, "busy"],
  [{ linger: "no" }, "lingering is disabled"],
  [{ unverified: true }, "Operation failed"],
  [{ serveReads: [exact.replace("4321", "9000")] }, "conflicting mapping"],
] as const)("new-service preflight refusal %j cannot seed defaults", ([options, reason]) =>
  Effect.gen(function* () {
    const f = fixture({ ...options, initiallyInstalled: false });
    const error = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer), Effect.flip);
    expect(error.message).toContain(reason);
    expect(f.writes).toEqual([]);
    expect(f.installs).toEqual([]);
    expect(f.files.has(`${baseDir}/service.env`)).toBe(false);
  }),
);

it.effect("removes only the exact persisted claim and confirms absence", () =>
  Effect.gen(function* () {
    const f = fixture({ serveReads: [exact, exact, "{}"] });
    const result = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.routeRemove({ baseDir }),
    ).pipe(Effect.provide(f.layer));
    expect(result.state).toBe("removed");
    expect(f.commands).toEqual([
      ["serve", "status", "--json"],
      ["serve", "status", "--json"],
      ["serve", "--https=8443", "--set-path=/", "off"],
      ["serve", "status", "--json"],
    ]);
  }),
);

it.effect.each([exact.replace("4321", "9000"), "{bad", exact.replaceAll("8443", "443")])(
  "route remove dry-run %s reads only",
  (config) =>
    Effect.gen(function* () {
      const f = fixture({ serveReads: [config] });
      const result = yield* Effect.flatMap(HostService.HostService, (service) =>
        service.routeRemove({ baseDir, dryRun: true }),
      ).pipe(Effect.provide(f.layer));
      expect(result.state).toBe("dry-run");
      expect(f.commands).toEqual([["serve", "status", "--json"]]);
      expect(f.writes).toEqual([]);
    }),
);

it.effect.each([exact.replace("4321", "9000"), "{bad"])(
  "route remove refuses %s without off",
  (config) =>
    Effect.gen(function* () {
      const f = fixture({ serveReads: [config] });
      yield* Effect.flatMap(HostService.HostService, (service) =>
        service.routeRemove({ baseDir }),
      ).pipe(Effect.provide(f.layer), Effect.flip);
      expect(f.commands).toEqual([["serve", "status", "--json"]]);
    }),
);

it.effect("failed off and unchanged readback report unknown without retry", () =>
  Effect.gen(function* () {
    const f = fixture({ serveReads: [exact, exact, exact], offFails: true });
    const error = yield* Effect.flatMap(HostService.HostService, (service) =>
      service.routeRemove({ baseDir }),
    ).pipe(Effect.provide(f.layer), Effect.flip);
    expect(error.message).toContain("Effect unknown");
    expect(f.commands.filter((args) => args.includes("off"))).toHaveLength(1);
    expect(f.commands.at(-1)).toEqual(["serve", "status", "--json"]);
  }),
);

it.effect("rejects relative bases and incomplete artifact options before setup writes", () =>
  Effect.gen(function* () {
    const f = fixture();
    for (const input of [
      { baseDir: "relative", port: 4321 },
      { baseDir, port: 4321, artifactDir: "/artifact" },
    ]) {
      yield* Effect.flatMap(HostService.HostService, (service) => service.setup(input)).pipe(
        Effect.provide(f.layer),
        Effect.flip,
      );
    }
    expect(f.commands).toEqual([]);
    expect(f.writes).toEqual([]);
  }),
);

it.effect(
  "setup verifies a preview cache again when the installed service is already current",
  () =>
    Effect.gen(function* () {
      const f = fixture({ initiallyInstalled: false });
      const result = yield* Effect.flatMap(HostService.HostService, (service) =>
        Effect.gen(function* () {
          const first = yield* service.setup({ baseDir, port: 4321 });
          const repeated = yield* service.setup({ baseDir, port: 4321 });
          return { first, repeated };
        }),
      ).pipe(Effect.provide(f.layer));
      expect(packageJson.version).toContain("-preview.");
      expect(result.first.state).toBe("installed");
      expect(result.repeated.status?.provenance).toBe("verified");
      expect(f.installs).toEqual([{ start: true }]);
      expect(f.commands.filter((args) => args[1] === "--version")).toEqual([
        [`${baseDir}/runtime/versions/${packageJson.version}/t3`, "--version"],
        [`${baseDir}/runtime/versions/${packageJson.version}/t3`, "--version"],
      ]);
      expect(
        f.commands.some(
          (args) => args.includes("off") || args.includes("--bg") || args[0] === "tar",
        ),
      ).toBe(false);
    }),
);

it.effect.each([
  "desktop",
  "target-qualified",
  "active-qualified",
  "tampered",
  "missing-marker",
] as const)("setup rejects %s before any config or unit writes", (failure) =>
  Effect.gen(function* () {
    const f = fixture({ initiallyInstalled: false });
    const versionDir = `${baseDir}/runtime/versions/${packageJson.version}`;
    if (failure === "desktop") {
      f.files.set(`${baseDir}/runtime/jones-active-install.json`, "{}");
    } else if (failure === "target-qualified") {
      f.files.set(`${versionDir}/.jones-runtime-receipt.json`, "{}");
    } else if (failure === "active-qualified") {
      f.files.set(
        `${baseDir}/runtime/service-state.json`,
        yield* encodeUnknownJson({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "0.0.44-preview.20261007.100.1",
        }),
      );
      f.files.set(
        `${baseDir}/runtime/versions/0.0.44-preview.20261007.100.1/.jones-runtime-receipt.json`,
        "{}",
      );
    } else if (failure === "tampered") {
      f.files.set(`${versionDir}/t3`, "tampered executable");
    } else {
      f.files.delete(`${versionDir}/.install-complete`);
    }
    yield* Effect.flatMap(HostService.HostService, (service) =>
      service.setup({ baseDir, port: 4321 }),
    ).pipe(Effect.provide(f.layer), Effect.flip);
    expect(f.writes).toEqual([]);
    expect(f.installs).toEqual([]);
    expect(f.commands.some((args) => args.includes("restart") || args.includes("bootstrap"))).toBe(
      false,
    );
  }),
);

it.effect.each(["desktop", "target-qualified", "active-qualified"] as const)(
  "stage-runtime rejects %s without changing the artifact cache",
  (failure) =>
    Effect.gen(function* () {
      const f = fixture();
      const versionDir = `${baseDir}/runtime/versions/${packageJson.version}`;
      f.files.set("/artifact/ARTIFACT.json", f.files.get(`${versionDir}/.jones-provenance.json`)!);
      if (failure === "desktop") {
        f.files.set(`${baseDir}/runtime/jones-active-install.json`, "{}");
      } else if (failure === "target-qualified") {
        f.files.set(`${versionDir}/.jones-runtime-receipt.json`, "{}");
      } else {
        f.files.set(
          `${baseDir}/runtime/service-state.json`,
          yield* encodeUnknownJson({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "0.0.44-preview.20261007.100.1",
          }),
        );
        f.files.set(
          `${baseDir}/runtime/versions/0.0.44-preview.20261007.100.1/.jones-runtime-receipt.json`,
          "{}",
        );
      }
      const before = Array.from(f.files.entries());
      yield* Effect.flatMap(HostService.HostService, (service) =>
        service.stageRuntime({
          baseDir,
          artifactDir: "/artifact",
          expectSourceCommit: "a".repeat(40),
        }),
      ).pipe(Effect.provide(f.layer), Effect.flip);
      expect(Array.from(f.files.entries())).toEqual(before);
      expect(f.writes).toEqual([]);
      expect(f.commands).toEqual([]);
    }),
);

it.effect.each(["invalid", "unreadable", "pending"] as const)(
  "setup and staging preserve %s prior service state without writes",
  (failure) =>
    Effect.gen(function* () {
      const f = fixture({ unreadableState: failure === "unreadable" });
      const versionDir = `${baseDir}/runtime/versions/${packageJson.version}`;
      f.files.set("/artifact/ARTIFACT.json", f.files.get(`${versionDir}/.jones-provenance.json`)!);
      const statePath = `${baseDir}/runtime/service-state.json`;
      f.files.set(
        statePath,
        failure === "invalid"
          ? "{broken"
          : yield* encodeUnknownJson({
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: packageJson.version,
              ...(failure === "pending"
                ? {
                    update: {
                      id: "pending-private-update",
                      fromVersion: packageJson.version,
                      targetVersion: "0.0.45-preview.20261008.102.1",
                      dbPath: `${baseDir}/userdata/state.sqlite`,
                      status: "pending",
                      phase: "accepted",
                    },
                  }
                : {}),
            }),
      );
      const before = Array.from(f.files.entries());
      const errors = yield* Effect.flatMap(HostService.HostService, (service) =>
        Effect.gen(function* () {
          const setup = yield* service.setup({ baseDir, port: 4321 }).pipe(Effect.flip);
          const stage = yield* service
            .stageRuntime({
              baseDir,
              artifactDir: "/artifact",
              expectSourceCommit: "a".repeat(40),
            })
            .pipe(Effect.flip);
          return [setup, stage];
        }),
      ).pipe(Effect.provide(f.layer));
      for (const error of errors)
        expect(error.cause).toMatchObject({
          _tag: "JonesRuntimePolicyError",
          reason: expect.stringContaining(
            failure === "pending"
              ? "pending"
              : failure === "unreadable"
                ? "Could not read"
                : "reconciliation",
          ),
        });
      expect(Array.from(f.files.entries())).toEqual(before);
      expect(f.writes).toEqual([]);
      expect(f.installs).toEqual([]);
      expect(f.commands).toEqual([]);
    }),
);
