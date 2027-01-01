// oxlint-disable effecttsgo/node-builtin-import -- builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  createDevRunnerEnv,
  DEFAULT_T3_HOME,
  devRunnerCli,
  resolveModePortOffsets,
  runDevRunnerWithInput,
} from "./dev-runner.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

// The voice and queue names a fixture sets, and the identity bindings the policy always removes.
const VOICE_QUEUE_FIXTURE_NAMES = [
  "T3CODE_VOICE_REVIEW_BROKER_URL",
  "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE",
  "T3CODE_VOICE_REVIEW_SOURCE_ID",
  "T3CODE_WORK_QUEUE_METADATA_PATH",
  "T3CODE_WORK_QUEUE_METADATA_QUEUE_ID",
  "T3CODE_WORK_QUEUE_METADATA_HOST_ID",
  "T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF",
  "T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID",
  "T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS",
] as const;
const VOICE_IDENTITY_BINDING_NAMES = [
  "T3CODE_VOICE_REVIEW_NATIVE_BINDING",
  "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
  "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
] as const;

/** Synthetic fixture values under `<home>/fixture/`, plus the three identity bindings. */
function voiceQueueFixtureEnv(home: string): Record<string, string> {
  const dir = NodePath.join(home, "fixture");
  const env: Record<string, string> = {
    T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:43111",
    T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: NodePath.join(dir, "reviewer-token"),
    T3CODE_VOICE_REVIEW_SOURCE_ID: "fixture-voice",
    T3CODE_WORK_QUEUE_METADATA_PATH: NodePath.join(dir, "queue-metadata.json"),
    T3CODE_WORK_QUEUE_METADATA_QUEUE_ID: "fixture-queue",
    T3CODE_WORK_QUEUE_METADATA_HOST_ID: "fixture-host",
    T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF: "fixture-environment",
    T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID: "fixture-exporter",
    T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS: "15000",
  };
  for (const name of VOICE_IDENTITY_BINDING_NAMES) env[name] = "synthetic-identity-binding";
  return env;
}

/** Writes the fixture files `voiceQueueFixtureEnv` names, inside a temporary home only. */
function writeVoiceQueueFixture(home: string): void {
  NodeFS.mkdirSync(NodePath.join(home, "fixture"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "fixture", "reviewer-token"), "synthetic\n");
  NodeFS.writeFileSync(NodePath.join(home, "fixture", "queue-metadata.json"), "{}");
}

const voiceQueueSurvivors = (env: Record<string, string | undefined>) =>
  [...VOICE_QUEUE_FIXTURE_NAMES, ...VOICE_IDENTITY_BINDING_NAMES].filter(
    (name) => env[name] !== undefined,
  );

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { T3CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("turns product analytics off unless the developer opts in", () =>
      Effect.gen(function* () {
        const input = {
          mode: "dev",
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        } as const;
        const byDefault = yield* createDevRunnerEnv({ ...input, baseEnv: {} });
        const optedIn = yield* createDevRunnerEnv({
          ...input,
          baseEnv: { T3CODE_TELEMETRY_ENABLED: "true" },
        });

        assert.equal(byDefault.T3CODE_TELEMETRY_ENABLED, "false");
        assert.equal(optedIn.T3CODE_TELEMETRY_ENABLED, "true");
      }),
    );

    it.effect("strips inherited live voice and queue variables and logs names only", () =>
      Effect.gen(function* () {
        const names = [
          "T3CODE_VOICE_REVIEW_BROKER_URL",
          "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE",
          "T3CODE_VOICE_REVIEW_SOURCE_ID",
          "T3CODE_VOICE_REVIEW_NATIVE_BINDING",
          "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
          "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
          "T3CODE_WORK_QUEUE_METADATA_PATH",
          "T3CODE_WORK_QUEUE_METADATA_QUEUE_ID",
          "T3CODE_WORK_QUEUE_METADATA_HOST_ID",
          "T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF",
          "T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID",
          "T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS",
        ] as const;
        // Synthetic stand-ins for live values, including a loopback URL and a path that the
        // fixture rule would accept if the home allowed it.
        const baseEnv: Record<string, string> = { UNRELATED_SETTING: "kept" };
        for (const name of names) baseEnv[name] = `synthetic-sentinel-${name}`;
        baseEnv.T3CODE_VOICE_REVIEW_BROKER_URL = "http://127.0.0.1:1";
        const lines: string[] = [];

        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv,
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        }).pipe(
          Effect.provide(
            Logger.layer([Logger.make((options) => void lines.push(String(options.message)))]),
          ),
        );

        for (const name of names) assert.equal(env[name], undefined, name);
        assert.equal(env.UNRELATED_SETTING, "kept");
        const logged = lines.join("\n");
        for (const name of names) assert.include(logged, name);
        assert.notInclude(logged, "synthetic-sentinel");
        assert.notInclude(logged, "127.0.0.1");
      }),
    );

    describe("voice and queue fixture home", () => {
      const makeAccountHome = Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-voice-")),
        ),
        (home) => Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
      );

      const envFor = (input: {
        readonly accountHome: string;
        readonly valuesHome: string;
        readonly t3Home: string | undefined;
        readonly t3HomeFromFlag: boolean | undefined;
      }) =>
        createDevRunnerEnv({
          mode: "dev",
          baseEnv: voiceQueueFixtureEnv(input.valuesHome),
          serverOffset: 0,
          webOffset: 0,
          t3Home: input.t3Home,
          t3HomeFromFlag: input.t3HomeFromFlag,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, input.accountHome));

      it.effect("removes them when --home-dir names the live ~/.t3", () =>
        Effect.gen(function* () {
          const accountHome = yield* makeAccountHome;
          const liveHome = NodePath.join(accountHome, ".t3");
          writeVoiceQueueFixture(liveHome);

          const env = yield* envFor({
            accountHome,
            valuesHome: liveHome,
            t3Home: liveHome,
            t3HomeFromFlag: true,
          });

          assert.equal(env.T3CODE_HOME, undefined);
          assert.deepEqual(voiceQueueSurvivors(env), []);
        }).pipe(Effect.scoped),
      );

      it.effect("keeps a fixture under a non-live --home-dir, without the identity bindings", () =>
        Effect.gen(function* () {
          const accountHome = yield* makeAccountHome;
          const explicitHome = NodePath.join(accountHome, "explicit-home");
          writeVoiceQueueFixture(explicitHome);

          const env = yield* envFor({
            accountHome,
            valuesHome: explicitHome,
            t3Home: explicitHome,
            t3HomeFromFlag: true,
          });

          assert.equal(env.T3CODE_HOME, explicitHome);
          assert.deepEqual(voiceQueueSurvivors(env), [...VOICE_QUEUE_FIXTURE_NAMES]);
        }).pipe(Effect.scoped),
      );

      it.effect("removes them for a home that did not come from --home-dir", () =>
        Effect.gen(function* () {
          const accountHome = yield* makeAccountHome;
          // A worktree default or an ambient T3CODE_HOME reaches createDevRunnerEnv as t3Home.
          const selectedHome = NodePath.join(accountHome, "worktree", ".t3");
          writeVoiceQueueFixture(selectedHome);

          for (const t3HomeFromFlag of [undefined, false]) {
            const env = yield* envFor({
              accountHome,
              valuesHome: selectedHome,
              t3Home: selectedHome,
              t3HomeFromFlag,
            });

            assert.equal(env.T3CODE_HOME, selectedHome);
            assert.deepEqual(voiceQueueSurvivors(env), [], String(t3HomeFromFlag));
          }
        }).pipe(Effect.scoped),
      );

      it.effect("removes them for the implicit default home", () =>
        Effect.gen(function* () {
          const accountHome = yield* makeAccountHome;
          // Paths only: nothing is written to, or read from, the default home.
          const defaultHome = yield* DEFAULT_T3_HOME;

          for (const t3HomeFromFlag of [undefined, true]) {
            const env = yield* envFor({
              accountHome,
              valuesHome: defaultHome,
              t3Home: undefined,
              t3HomeFromFlag,
            });

            assert.equal(env.T3CODE_HOME, undefined);
            assert.deepEqual(voiceQueueSurvivors(env), [], String(t3HomeFromFlag));
          }
        }).pipe(Effect.scoped),
      );
    });

    it.effect.each(["dev"] as const)("leaves the client backend URLs unset in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.T3CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited T3CODE_HOST and T3CODE_LAN from a parent T3 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.T3CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("expands a home-relative T3 home the way the server does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.T3CODE_HOME),
          );

        assert.equal(yield* homeFor("~/t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("  ~/t3-dev  "), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~someone/t3-dev"), path.resolve("~someone/t3-dev"));
        assert.equal(yield* homeFor("relative/t3-dev"), path.resolve("relative/t3-dev"));
        assert.equal(yield* homeFor("/tmp/t3-dev"), path.resolve("/tmp/t3-dev"));
        // An explicit ~/.t3 would put state in the live userdata; leaving it implicit selects ~/.t3/dev.
        assert.equal(yield* homeFor("~/.t3"), undefined);
        assert.equal(yield* homeFor("~/.t3/"), undefined);
        assert.equal(yield* homeFor("/home/dev/.t3/"), undefined);
      }),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit T3CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { T3CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.T3CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.T3CODE_PORT}`);
        }),
      );
    });

    describe("t3 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedEnv = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
        readonly inheritedEnv?: Record<string, string>;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: input.t3Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.t3 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(HostProcess.Environment, {
              ...input.inheritedEnv,
              ...(input.ambientHome === undefined ? {} : { T3CODE_HOME: input.ambientHome }),
            }),
          );

          return captured ?? {};
        });

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
      }) => Effect.map(spawnedEnv(input), (env) => env.T3CODE_HOME);

      const makeMainCheckout = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-main-"));
          // A .git directory is a main checkout, so the worktree default does not apply.
          NodeFS.mkdirSync(NodePath.join(root, ".git"));
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      it.effect("passes voice and queue fixture values only for an explicit --home-dir", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const explicitHome = path.join(path.resolve(root), "explicit-home");
          writeVoiceQueueFixture(explicitHome);
          const explicit = yield* spawnedEnv({
            t3Home: explicitHome,
            cwd: root,
            ambientHome: undefined,
            inheritedEnv: voiceQueueFixtureEnv(explicitHome),
          });
          assert.equal(explicit.T3CODE_HOME, explicitHome);
          assert.deepEqual(voiceQueueSurvivors(explicit), [...VOICE_QUEUE_FIXTURE_NAMES]);

          const worktreeHome = path.join(path.resolve(root), ".t3");
          writeVoiceQueueFixture(worktreeHome);
          const worktreeDefault = yield* spawnedEnv({
            t3Home: undefined,
            cwd: root,
            ambientHome: undefined,
            inheritedEnv: voiceQueueFixtureEnv(worktreeHome),
          });
          assert.equal(worktreeDefault.T3CODE_HOME, worktreeHome);
          assert.deepEqual(voiceQueueSurvivors(worktreeDefault), []);

          const checkout = yield* makeMainCheckout;
          const ambientHome = path.join(path.resolve(checkout), "ambient-home");
          writeVoiceQueueFixture(ambientHome);
          const ambient = yield* spawnedEnv({
            t3Home: undefined,
            cwd: checkout,
            ambientHome,
            inheritedEnv: voiceQueueFixtureEnv(ambientHome),
          });
          assert.equal(ambient.T3CODE_HOME, ambientHome);
          assert.deepEqual(voiceQueueSurvivors(ambient), []);
        }).pipe(Effect.scoped),
      );

      it.effect("prefers the worktree .t3 over an ambient T3CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".t3"));
        }).pipe(Effect.scoped),
      );

      it.effect("seeds a worktree database from ~/.t3 only when it has none", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
          NodeFS.writeFileSync(path.join(home, ".t3", "userdata", "statev2.sqlite"), "");

          const spawnedArgs = (seed: boolean | undefined) =>
            Effect.gen(function* () {
              const spawned: Array<ReadonlyArray<string>> = [];
              const spawnerLayer = Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  spawned.push(
                    (command as unknown as { readonly args: ReadonlyArray<string> }).args,
                  );
                  return Effect.succeed(mockProcess(0));
                }),
              );
              yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed }).pipe(
                Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.WorkingDirectory, root),
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(HostProcess.Environment, {}),
                // Each run is its own runner process, which releases the state directory lock.
                Effect.scoped,
              );
              return spawned.filter((args) =>
                args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
              );
            });

          assert.deepStrictEqual(yield* spawnedArgs(false), []);
          assert.deepStrictEqual(yield* spawnedArgs(undefined), []);
          const [seedArgs] = yield* spawnedArgs(true);
          assert.includeMembers([...(seedArgs ?? [])], ["--base-dir", path.join(root, ".t3")]);

          // Either database means the worktree already has data.
          for (const name of ["state.sqlite", "statev2.sqlite"]) {
            const file = path.join(root, ".t3", "userdata", name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true });
            NodeFS.writeFileSync(file, "");
            assert.deepStrictEqual(yield* spawnedArgs(true), []);
            NodeFS.rmSync(file);
          }
        }).pipe(Effect.scoped),
      );

      it.effect.each([
        { sourceBytes: 500 * 1024 * 1024 - 1, shouldSeed: true },
        { sourceBytes: 500 * 1024 * 1024, shouldSeed: true },
        { sourceBytes: 500 * 1024 * 1024 + 1, shouldSeed: false },
      ])(
        "checks source size before seeding an empty worktree: $sourceBytes bytes",
        ({ sourceBytes, shouldSeed }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const home = path.join(root, "home");
            const source = path.join(home, ".t3", "userdata", "statev2.sqlite");
            NodeFS.mkdirSync(path.dirname(source), { recursive: true });
            NodeFS.writeFileSync(source, "");
            const spawned: Array<ReadonlyArray<string>> = [];
            const warnings: Array<string> = [];
            const spawnerLayer = Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                spawned.push((command as unknown as { readonly args: ReadonlyArray<string> }).args);
                return Effect.succeed(mockProcess(0));
              }),
            );

            yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed: true }).pipe(
              Effect.provide([
                emptyConfigLayer,
                netServiceLayer,
                spawnerLayer,
                Logger.layer([
                  Logger.make((options) => {
                    if (options.logLevel === "Warn") warnings.push(String(options.message));
                  }),
                ]),
              ]),
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                stat: (file) =>
                  fs
                    .stat(file)
                    .pipe(
                      Effect.map((info) =>
                        file === source ? { ...info, size: ByteSize.bytes(sourceBytes) } : info,
                      ),
                    ),
              }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.WorkingDirectory, root),
              Effect.provideService(HostProcess.HomeDirectory, home),
              Effect.provideService(HostProcess.Environment, {}),
            );

            assert.equal(
              spawned.some((args) => args.some((arg) => arg.endsWith("migrate-dev-db.ts"))),
              shouldSeed,
            );
            assert.deepStrictEqual(spawned.at(-1), [
              "run",
              "--filter=t3",
              "dev",
              ...devServerInput.runArgs,
            ]);
            if (shouldSeed) {
              assert.deepStrictEqual(warnings, []);
            } else {
              assert.lengthOf(warnings, 1);
              assert.include(warnings[0]!, source);
              assert.include(warnings[0]!, "skipping automatic database seeding");
              assert.include(warnings[0]!, "vp run migrate-dev-db");
            }
          }).pipe(Effect.scoped),
      );

      it.effect.each([
        { name: "default startup", args: [], env: {}, seed: false },
        { name: "explicit flag opt-in", args: ["--seed"], env: {}, seed: true },
        { name: "environment opt-in", args: [], env: { T3CODE_DEV_SEED: "1" }, seed: true },
        { name: "environment opt-out", args: [], env: { T3CODE_DEV_SEED: "0" }, seed: false },
        {
          name: "flag opt-in overrides environment fallback",
          args: ["--seed"],
          env: { T3CODE_DEV_SEED: "0" },
          seed: true,
        },
        {
          name: "flag opt-out overrides environment opt-in",
          args: ["--no-seed"],
          env: { T3CODE_DEV_SEED: "1" },
          seed: false,
        },
        {
          name: "explicit isolated home is not auto-seeded",
          args: ["--seed"],
          env: {},
          seed: false,
          explicitHome: true,
        },
        { name: "dry run with opt-in", args: ["--seed", "--dry-run"], env: {}, seed: false },
        {
          name: "existing V1 data with opt-in",
          args: ["--seed"],
          env: {},
          seed: false,
          existingDatabase: "state.sqlite",
        },
        {
          name: "existing V2 data with opt-in",
          args: ["--seed"],
          env: {},
          seed: false,
          existingDatabase: "statev2.sqlite",
        },
      ])("Jones seed privacy: $name", (scenario) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const root = yield* makeWorktree;
          const home = path.join(root, "synthetic-home");
          const privateRoot = path.join(home, ".t3");
          const source = path.join(privateRoot, "userdata", "statev2.sqlite");
          NodeFS.mkdirSync(path.dirname(source), { recursive: true });
          NodeFS.writeFileSync(source, "synthetic-source-unchanged");
          const existingDatabase =
            "existingDatabase" in scenario && scenario.existingDatabase
              ? path.join(root, ".t3", "userdata", scenario.existingDatabase)
              : undefined;
          if (existingDatabase !== undefined) {
            NodeFS.mkdirSync(path.dirname(existingDatabase), { recursive: true });
            NodeFS.writeFileSync(existingDatabase, "existing-worktree-data");
          }
          const sourceAccesses: string[] = [];
          const observe = (file: string) => {
            if (file === privateRoot || file.startsWith(`${privateRoot}${path.sep}`)) {
              sourceAccesses.push(file);
            }
          };
          const observedFs: FileSystem.FileSystem = {
            ...fs,
            exists: (file) => {
              observe(file);
              return fs.exists(file);
            },
            stat: (file) => {
              observe(file);
              return fs.stat(file);
            },
            readFile: (file) => {
              observe(file);
              return fs.readFile(file);
            },
            readFileString: (file, encoding) => {
              observe(file);
              return fs.readFileString(file, encoding);
            },
          };
          const spawned: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              spawned.push((command as unknown as { readonly args: ReadonlyArray<string> }).args);
              return Effect.succeed(mockProcess(0));
            }),
          );
          const args = ["dev:server", "--port", "13773", ...scenario.args];
          if ("explicitHome" in scenario) {
            args.push("--home-dir", path.join(root, "isolated-destination"));
          }
          yield* Command.runWith(devRunnerCli, { version: "0.0.0" })(args).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: scenario.env })),
                netServiceLayer,
                spawnerLayer,
              ),
            ),
            Effect.provideService(FileSystem.FileSystem, observedFs),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, scenario.env),
          );
          const seedCommands = spawned.filter((args) =>
            args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
          );
          if (scenario.seed) {
            assert.deepStrictEqual(sourceAccesses, [source]);
            assert.equal(seedCommands.length, 1);
            assert.deepStrictEqual(seedCommands[0]?.slice(1), [
              "--base-dir",
              path.join(root, ".t3"),
              "--source",
              source,
            ]);
          } else {
            assert.deepStrictEqual(sourceAccesses, []);
            assert.deepStrictEqual(seedCommands, []);
          }
          assert.equal(NodeFS.readFileSync(source, "utf8"), "synthetic-source-unchanged");
          if (existingDatabase !== undefined) {
            assert.equal(NodeFS.readFileSync(existingDatabase, "utf8"), "existing-worktree-data");
          }
        }).pipe(Effect.scoped),
      );
    });
  });
});
