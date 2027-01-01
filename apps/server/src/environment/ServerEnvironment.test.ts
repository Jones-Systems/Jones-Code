/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import { resolveServerParallelismProfile } from "../jones/serverParallelism/config.ts";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as ServerHttp from "../http.ts";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

const encodeDescriptor = Schema.encodeEffect(ExecutionEnvironmentDescriptor);

class DescriptorTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.metadata,
) {}

const buildMetadata = vi.hoisted(
  () => ({ version: "0.0.45-preview.20261020.42.1" }) as Record<string, unknown>,
);
vi.mock("../../package.json", () => ({ default: buildMetadata }));

const layerServerEnvironment = (baseDir: string) =>
  ServerEnvironment.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerIsolatedServerConfig(baseDir)),
  );

const layerEmptySecretStore = Layer.succeed(
  ServerSecretStore.ServerSecretStore,
  ServerSecretStore.ServerSecretStore.of({
    get: () => Effect.succeedNone,
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: () => Effect.void,
  }),
);

const makeServerConfig = Effect.fn(function* (baseDir: string) {
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);

  return {
    serverParallelism: resolveServerParallelismProfile(undefined),
    ...derivedPaths,
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    cwd: process.cwd(),
    baseDir,
    mode: "web",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    port: 0,
    host: undefined,
    desktopBootstrapToken: undefined,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: false,
    startupPresentation: "browser",
  } satisfies ServerConfig.ServerConfig["Service"];
});

// Descriptor fixtures need isolated state, not native database startup admission,
// which also inspects the desktop profile inherited from the launching process.
const layerIsolatedServerConfig = (baseDir: string) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
      return config;
    }),
  );

// Descriptor tests do not inherit the launching service's managed-child context.
const layerDescriptorHost = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HostProcess.Environment, {}),
  // Upstream's environment reads server settings; tests that need specific ones provide their own.
  ServerSettings.layerTest(),
);

it.layer(layerDescriptorHost)("ServerEnvironmentLive", (it) => {
  it.effect(
    "advertises personal Workstreams without legacy native enrollment in descriptor and HTTP",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        // Keep the environment's background reads scoped to both descriptor requests.
        const services = yield* Layer.build(layerServerEnvironment(baseDir));
        const environment = Context.get(services, ServerEnvironment.ServerEnvironment);
        const before = yield* environment.getDescriptor;
        expect(before.capabilities.workstreamsPersonal).toEqual({ version: 1 });
        for (const key of [
          "workstreamsNative",
          "workstreamOperations",
          "workstreamsPeerSetup",
          "workstreamsLegacyReconciliation",
          "workstreamsLegacyReceipts",
        ]) {
          expect(Object.hasOwn(before.capabilities, key)).toBe(false);
        }
        const routes = HttpApiBuilder.layer(DescriptorTestApi).pipe(
          Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
          Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, environment)),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );
        const http = yield* Effect.acquireRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
          (handler) => Effect.promise(() => handler.dispose()),
        );
        const readHttp = Effect.promise(() =>
          http.handler(new Request("https://native.invalid/.well-known/t3/environment")),
        ).pipe(
          Effect.flatMap((response) => {
            expect(response.status).toBe(200);
            return Effect.promise(() => response.json());
          }),
          Effect.flatMap(Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor)),
        );
        expect((yield* readHttp).capabilities.workstreamsPersonal).toEqual({ version: 1 });
        expect(yield* readHttp).toEqual(before);
      }),
  );
  // External queue dispatchers read the descriptor with a byte limit (t3q: 4096, raised to
  // 16384 alongside personal Workstreams HTTP). Every host-dependent branch is forced on.
  it.effect("keeps the descriptor with every optional branch within the queue read limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      buildMetadata.jonesSource = {
        repository: "Jones-Systems/Jones-Code",
        sha: "a".repeat(40),
        tree: "b".repeat(40),
      };
      buildMetadata.jonesBuildStartedAt = "2026-11-14T12:34:56.789Z";
      const served = yield* Effect.gen(function* () {
        return yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
      }).pipe(
        Effect.provide(layerServerEnvironment(baseDir)),
        Effect.ensuring(
          Effect.sync(() => {
            delete buildMetadata.jonesSource;
            delete buildMetadata.jonesBuildStartedAt;
          }),
        ),
      );
      expect(served.jonesSource).toBeDefined();
      expect(served.capabilities.workstreamsPersonalHttp).toEqual({ version: 1 });
      expect(served.capabilities.voiceReview).toEqual({ version: 2 });
      const maximal: ExecutionEnvironmentDescriptor = {
        ...served,
        label: "Synthetic environment label of typical hostname size",
        platform: { ...served.platform, machine: "mac-studio" },
        databaseMigration: 9999,
        capabilities: {
          ...served.capabilities,
          fastWorktreeCheckout: true,
          localServerStop: true,
          serverSelfUpdate: "desktop-managed",
          serverInstallation: {
            kind: "npm-global",
            prefix: "/Users/synthetic-owner/.local/share/npm-global",
          },
          serverSelfUpdateProgress: true,
          desktopAppUpdate: true,
          desktopAppChannelSwitch: true,
          agentActivityPublishing: true,
        },
      };
      const encoded = yield* encodeDescriptor(maximal);
      const bytes = new TextEncoder().encode(JSON.stringify(encoded)).length;
      yield* Effect.logInfo(`environment descriptor with every optional branch: ${bytes} bytes`);
      expect(bytes).toBeLessThan(16_384);
    }),
  );
  it.effect.each(["2026-10-20T21:13:43Z", undefined, "invalid"])(
    "forwards only valid embedded build time %s with the descriptor version",
    (startedAt) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        if (startedAt === undefined) delete buildMetadata.jonesBuildStartedAt;
        else buildMetadata.jonesBuildStartedAt = startedAt;
        const descriptor = yield* Effect.gen(function* () {
          return yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
        }).pipe(
          Effect.provide(layerServerEnvironment(baseDir)),
          Effect.ensuring(
            Effect.sync(() => {
              delete buildMetadata.jonesBuildStartedAt;
            }),
          ),
        );
        expect(descriptor.serverVersion).toBe(buildMetadata.version);
        expect(descriptor.jonesBuildStartedAt).toBe(
          startedAt === "invalid" ? undefined : startedAt,
        );
      }),
  );
  it.effect("publishes proven install ownership only for manually updated servers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const prefix = `${baseDir}/node`;
      const entry = `${prefix}/lib/node_modules/t3/dist/bin.mjs`;
      yield* fs.makeDirectory(`${prefix}/lib/node_modules/t3/dist`, { recursive: true });
      yield* fs.makeDirectory(`${prefix}/bin`, { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        `${prefix}/lib/node_modules/t3/package.json`,
        '{"name":"t3","version":"0.0.45","bin":{"t3":"./dist/bin.mjs"}}',
      );
      yield* fs.symlink(entry, `${prefix}/bin/t3`);
      const canonicalPrefix = yield* fs.realPath(prefix);
      const config = yield* makeServerConfig(baseDir);
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      for (const mode of ["web", "desktop"] as const) {
        const descriptor = yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return yield* environment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(ServerConfig.layer({ ...config, mode })),
            ),
          ),
          Effect.provideService(HostProcess.Arguments, ["node", entry]),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(descriptor.capabilities.serverInstallation).toEqual(
          mode === "web" && platform !== "win32"
            ? { kind: "npm-global", prefix: canonicalPrefix }
            : undefined,
        );
        expect(descriptor.capabilities.serverSelfUpdate).toBe(
          mode === "web" ? undefined : "desktop-managed",
        );
        expect(descriptor.capabilities).toMatchObject({
          previewPrivateSignIn: true,
          previewExclusivePrivateSignIn: true,
          settledWorktreeCleanup: true,
          storageCleanupRun: true,
          projectWorktreeCleanup: true,
          worktreesDirectory: true,
          threadAutoSettlementScope: true,
        });
      }
    }),
  );
  it.effect.each([
    { desktopAppUpdate: false, advertised: undefined },
    { desktopAppUpdate: true, advertised: true },
  ])(
    "advertises desktop app updates only when the desktop can install them ($desktopAppUpdate)",
    ({ desktopAppUpdate, advertised }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* makeServerConfig(baseDir);
        yield* fs.makeDirectory(config.stateDir, { recursive: true });
        const descriptor = yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return yield* environment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                ServerConfig.layer({
                  ...config,
                  mode: "desktop",
                  desktopTelemetryControlFd: 5,
                  desktopAppUpdate,
                }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Environment, {}),
        );
        const capabilities = descriptor.capabilities;
        expect({
          serverSelfUpdate: capabilities.serverSelfUpdate,
          desktopAppUpdate: capabilities.desktopAppUpdate,
          desktopAppChannelSwitch: capabilities.desktopAppChannelSwitch,
          serverSelfUpdateProgress: capabilities.serverSelfUpdateProgress,
        }).toEqual({
          serverSelfUpdate: "desktop-managed",
          desktopAppUpdate: advertised,
          desktopAppChannelSwitch: advertised,
          serverSelfUpdateProgress: advertised,
        });
      }),
  );
  it.effect.each([
    { platform: "darwin", architecture: "arm64", supported: true },
    { platform: "linux", architecture: "x64", libc: "musl", supported: false },
    { platform: "win32", architecture: "arm64", supported: false },
  ] as const)("advertises voice transcription on $platform-$architecture: $supported", (host) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-speech-test-",
      });
      const descriptor = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(
        Effect.provide(layerServerEnvironment(baseDir)),
        Effect.provideService(HostProcess.Platform, host.platform),
        Effect.provideService(HostProcess.Architecture, host.architecture),
        Effect.provideService(HostProcess.LinuxLibc, "libc" in host ? host.libc : "gnu"),
      );
      expect(descriptor.capabilities.voiceTranscription).toBe(host.supported);
    }),
  );
  it.effect.each([
    { name: "missing", content: undefined },
    { name: "empty", content: "" },
  ])("concurrent initializers recover a $name environment id file", ({ content }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const random = yield* SecureRandom.SecureRandom;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-concurrent-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });
      if (content !== undefined) {
        yield* fileSystem.writeFileString(serverConfig.environmentIdPath, content);
      }
      const bothGenerated = yield* Deferred.make<void>();
      const bothReadEmpty = yield* Deferred.make<void>();
      const firstInitialized = yield* Deferred.make<void>();
      let remaining = 2;
      let emptyReads = 0;
      const readIdentity = Effect.gen(function* () {
        const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
        return yield* identity.getEnvironmentId;
      }).pipe(
        Effect.tap(() => Deferred.succeed(firstInitialized, undefined)),
        Effect.provide(Layer.fresh(ServerEnvironment.layerIdentity)),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (path) =>
            fileSystem.readFileString(path).pipe(
              Effect.tap(
                Effect.fn(function* (value) {
                  if (path !== serverConfig.environmentIdPath || remaining > 0 || value.trim()) {
                    return;
                  }
                  if (++emptyReads === 2) {
                    yield* Deferred.succeed(bothReadEmpty, undefined);
                    yield* Deferred.await(firstInitialized);
                  } else {
                    yield* Deferred.await(bothReadEmpty);
                  }
                }),
              ),
            ),
        }),
        Effect.provideService(SecureRandom.SecureRandom, {
          ...random,
          uuidV4: (() =>
            Effect.gen(function* () {
              const id = yield* random.uuidV4();
              if (--remaining === 0) {
                yield* Deferred.succeed(bothGenerated, undefined);
              }
              yield* Deferred.await(bothGenerated);
              return id;
            })) as SecureRandom.SecureRandom["Service"]["uuidV4"],
        }),
      );

      const [first, second] = yield* Effect.all([readIdentity, readIdentity], {
        concurrency: "unbounded",
      });
      const persisted = yield* fileSystem.readFileString(serverConfig.environmentIdPath);

      expect(first).toBe(second);
      expect(persisted.trim()).toBe(first);
    }),
  );

  it.effect("persists the environment id across service restarts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-test-",
      });

      const first = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));
      const second = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));

      expect(first.environmentId).toBe(second.environmentId);
      expect(first.orchestrationProtocolVersion).toBe(ORCHESTRATION_PROTOCOL_VERSION);
      expect(second.capabilities.workstreamsPersonal).toEqual({ version: 1 });
      expect(second.capabilities.repositoryIdentity).toBe(true);
      expect(second.capabilities.connectionProbe).toBe(true);
      expect(second.capabilities.threadStop).toBe(true);
      expect(second.capabilities.attachmentUploads).toBe(true);
      expect(second.capabilities.fileAttachments).toEqual({ maxUploadBytes: 50 * 1024 * 1024 });
      expect(second.capabilities.pullRequests).toBe(true);
      expect(second.capabilities.requiredWorktreeBootstrap).toBe(true);
      expect(second.capabilities.usagePriceOverrides).toBe(true);
      expect(second.capabilities.threadActiveReorder).toBe(true);
      expect(second.capabilities.threadTitleRegeneration).toBe(true);
      expect(second.capabilities.queuedRunStart).toBe(true);
      expect(second.capabilities.threadPullRequests).toBe(true);
      expect(second.capabilities.threadPullRequestLinking).toBe(true);
      expect(second.capabilities.serverResolvedCommandContext).toBe(true);
      expect(second.capabilities.projectProviderInstanceOverrides).toBe(true);
      expect(second.capabilities.wsAckWindow).toBe(4);
      expect(second.capabilities.agentActivityPublishing).toBe(false);
    }),
  );

  it.effect("names itself from settings and falls back to the machine name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-name-test-",
      });
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const machineName = (yield* serverEnvironment.getDescriptor).label;

        yield* settings.updateSettings({ environmentName: "Big Box" });
        expect((yield* serverEnvironment.getDescriptor).label).toBe("Big Box");

        yield* settings.updateSettings({ environmentName: "" });
        expect((yield* serverEnvironment.getDescriptor).label).toBe(machineName);
      }).pipe(
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );
    }),
  );

  it.effect("reports agent activity publishing from the current secret state", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-publish-test-",
      });
      const layerTest = Layer.mergeAll(
        ServerEnvironment.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerSettings.layerTest()),
        ),
        ServerSecretStore.layer,
      ).pipe(Layer.provide(layerIsolatedServerConfig(baseDir)));

      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const encode = (value: string) => new TextEncoder().encode(value);

        const unlinked = yield* serverEnvironment.getDescriptor;
        expect(unlinked.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
        const withoutLink = yield* serverEnvironment.getDescriptor;
        expect(withoutLink.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(RELAY_URL_SECRET, encode(""));
        yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential"));
        const emptyUrl = yield* serverEnvironment.getDescriptor;
        expect(emptyUrl.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(RELAY_URL_SECRET, encode("https://relay.example"));
        const linked = yield* serverEnvironment.getDescriptor;
        expect(linked.capabilities.agentActivityPublishing).toBe(true);

        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("false"));
        const disabled = yield* serverEnvironment.getDescriptor;
        expect(disabled.capabilities.agentActivityPublishing).toBe(false);
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("requires desktop mode and a control fd to advertise desktop app updates", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-desktop-update-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });

      const describeWith = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
        Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(
                ServerConfig.layer({ ...serverConfig, desktopAppUpdate: true, ...overrides }),
              ),
            ),
          ),
        );

      const withFd = yield* describeWith({ mode: "desktop", desktopTelemetryControlFd: 5 });
      expect(withFd.capabilities.serverSelfUpdate).toBe("desktop-managed");
      expect(withFd.capabilities.desktopAppUpdate).toBe(true);
      expect(withFd.capabilities.serverSelfUpdateProgress).toBe(true);
      expect(withFd.capabilities.serverUpdateThreadContinuation).toBeUndefined();

      const withoutFd = yield* describeWith({ mode: "desktop" });
      expect(withoutFd.capabilities.serverSelfUpdate).toBe("desktop-managed");
      expect(withoutFd.capabilities.desktopAppUpdate).toBeUndefined();
      expect(withoutFd.capabilities.serverSelfUpdateProgress).toBeUndefined();
      expect(withoutFd.capabilities.serverUpdateThreadContinuation).toBeUndefined();

      const web = yield* describeWith({ mode: "web", desktopTelemetryControlFd: 5 });
      expect(web.capabilities.desktopAppUpdate).toBeUndefined();
    }),
  );

  it.effect("structures persisted environment id filesystem failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-error-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      const environmentIdPath = serverConfig.environmentIdPath;
      const tempPath = `${environmentIdPath}.tmp`;
      const methodByOperation = {
        check: "exists",
        read: "readFileString",
        write: "writeFileString",
      } as const;

      for (const operation of ["check", "read", "write"] as const) {
        const writeAttempts: string[] = [];
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: methodByOperation[operation],
          description: "permission denied",
          pathOrDescriptor: environmentIdPath,
        });
        const layerFailingFileSystem = FileSystem.layerNoop({
          exists: () =>
            operation === "check" ? Effect.fail(cause) : Effect.succeed(operation === "read"),
          readFileString: () => Effect.fail(cause),
          makeTempFileScoped: () => Effect.succeed(tempPath),
          writeFileString: (path) => {
            writeAttempts.push(path);
            return Effect.fail(cause);
          },
        });

        const error = yield* Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(Layer.merge(ServerConfig.layer(serverConfig), layerFailingFileSystem)),
            ),
          ),
          Effect.flip,
        );

        expect(isServerEnvironmentIdPersistenceError(error)).toBe(true);
        if (!isServerEnvironmentIdPersistenceError(error)) {
          throw error;
        }
        expect(error.operation).toBe(operation);
        expect(error.environmentIdPath).toBe(environmentIdPath);
        expect(error.cause).toBe(cause);
        expect(writeAttempts).toEqual(operation === "write" ? [tempPath] : []);
      }
    }),
  );
  it.effect.each([
    { name: "missing", content: undefined },
    { name: "empty", content: "" },
    { name: "whitespace-only", content: " \t\n" },
  ])("concurrent initializers recover a $name environment id file", ({ content }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const crypto = yield* SecureRandom.SecureRandom;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-concurrent-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });
      if (content !== undefined) {
        yield* fileSystem.writeFileString(serverConfig.environmentIdPath, content);
      }
      const bothGenerated = yield* Deferred.make<void>();
      const bothReadEmpty = yield* Deferred.make<void>();
      const firstInitialized = yield* Deferred.make<void>();
      let remaining = 2;
      let emptyReads = 0;
      const readIdentity = Effect.gen(function* () {
        const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
        return yield* identity.getEnvironmentId;
      }).pipe(
        Effect.tap(() => Deferred.succeed(firstInitialized, undefined)),
        Effect.provide(Layer.fresh(ServerEnvironment.layerIdentity)),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (path) =>
            fileSystem.readFileString(path).pipe(
              Effect.tap(
                Effect.fn(function* (value) {
                  if (path !== serverConfig.environmentIdPath || remaining > 0 || value.trim()) {
                    return;
                  }
                  // Both observe the empty file, but one repairs it after the other has finished.
                  if (++emptyReads === 2) {
                    yield* Deferred.succeed(bothReadEmpty, undefined);
                    yield* Deferred.await(firstInitialized);
                  } else {
                    yield* Deferred.await(bothReadEmpty);
                  }
                }),
              ),
            ),
        }),
        Effect.provideService(SecureRandom.SecureRandom, {
          ...crypto,
          uuidV4: (() =>
            Effect.gen(function* () {
              const id = yield* crypto.uuidV4();
              if (--remaining === 0) {
                yield* Deferred.succeed(bothGenerated, undefined);
              }
              yield* Deferred.await(bothGenerated);
              return id;
            })) as SecureRandom.SecureRandom["Service"]["uuidV4"],
        }),
      );

      const [first, second] = yield* Effect.all([readIdentity, readIdentity], {
        concurrency: "unbounded",
      });
      const persisted = yield* fileSystem.readFileString(serverConfig.environmentIdPath);

      expect(first).toBe(second);
      expect(persisted.trim()).toBe(first);
    }),
  );

  it.effect("persists the environment id across service restarts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-test-",
      });

      const first = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));
      const second = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));

      expect(first.environmentId).toBe(second.environmentId);
      expect(first.orchestrationProtocolVersion).toBe(ORCHESTRATION_PROTOCOL_VERSION);
      expect(first.orchestrationProtocolVersion).toBe(2);
      for (const descriptor of [first, second]) {
        expect(descriptor.capabilities.queueDispatch).toEqual({
          schemaVersion: "t3.queue-dispatch-capability/v1",
          orchestrationProtocolVersion: 1,
          dispatchGuard: "t3.thread-turn-dispatch-guard/v1",
          commandObservation: "t3.command-observation/v1",
          persistedRejection: "t3.command-rejection/v1",
          providerInventory: "t3.provider-queue-inventory/v1",
          qualifiedQuota: "codex.t3-qualified-quota/v1",
          authSession: "t3.auth-session-cli/v1",
        });
        expect(descriptor.capabilities.workQueueMetadata).toBe(true);
      }
      expect(second.capabilities.workstreamsPersonal).toEqual({ version: 1 });
      expect(second.capabilities.repositoryIdentity).toBe(true);
      expect(second.capabilities.worktreeDefaultBase).toBe(true);
      expect(second.capabilities.queuedToolBoundaryDelivery).toBe(true);
      expect(second.capabilities.connectionProbe).toBe(true);
      expect(second.capabilities.attachmentUploads).toBe(true);
      expect(second.capabilities.fileAttachments).toEqual({ maxUploadBytes: 50 * 1024 * 1024 });
      expect(second.capabilities.pullRequests).toBe(true);
      expect(second.capabilities.requiredWorktreeBootstrap).toBe(true);
      expect(second.capabilities.usagePriceOverrides).toBe(true);
      expect(second.capabilities.threadActiveReorder).toBe(true);
      expect(second.capabilities.threadTitleRegeneration).toBe(true);
      expect(second.capabilities.queuedRunStart).toBe(true);
      expect(second.capabilities.threadPullRequests).toBe(true);
      expect(second.capabilities.threadPullRequestLinking).toBe(true);
      expect(second.capabilities.serverResolvedCommandContext).toBe(true);
      expect(second.capabilities.agentActivityPublishing).toBe(false);
    }),
  );

  it.effect("reports agent activity publishing from the current secret state", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-publish-test-",
      });
      const layerTest = Layer.mergeAll(
        ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer)),
        ServerSecretStore.layer,
      ).pipe(Layer.provide(layerIsolatedServerConfig(baseDir)));

      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const encode = (value: string) => new TextEncoder().encode(value);

        const unlinked = yield* serverEnvironment.getDescriptor;
        expect(unlinked.capabilities.agentActivityPublishing).toBe(false);

        // The opt-in alone is not enough: without relay link credentials no
        // publish would leave this environment.
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
        const withoutLink = yield* serverEnvironment.getDescriptor;
        expect(withoutLink.capabilities.agentActivityPublishing).toBe(false);

        // Empty credentials are as unconfigured as missing ones: the
        // publisher's truthiness gate skips them, so the capability must not
        // advertise publishing.
        yield* secrets.set(RELAY_URL_SECRET, encode(""));
        yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential"));
        const emptyUrl = yield* serverEnvironment.getDescriptor;
        expect(emptyUrl.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(RELAY_URL_SECRET, encode("https://relay.example"));
        const linked = yield* serverEnvironment.getDescriptor;
        expect(linked.capabilities.agentActivityPublishing).toBe(true);

        // The toggle changes at runtime, so the same service instance must
        // reflect a flip without a restart.
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("false"));
        const disabled = yield* serverEnvironment.getDescriptor;
        expect(disabled.capabilities.agentActivityPublishing).toBe(false);
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("requires desktop mode and a control fd to advertise desktop app updates", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-desktop-update-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });

      const describeWith = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
        Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(
                ServerConfig.layer({ ...serverConfig, desktopAppUpdate: true, ...overrides }),
              ),
            ),
          ),
        );

      const withFd = yield* describeWith({ mode: "desktop", desktopTelemetryControlFd: 5 });
      expect(withFd.capabilities.serverSelfUpdate).toBe("desktop-managed");
      expect(withFd.capabilities.desktopAppUpdate).toBe(true);
      expect(withFd.capabilities.serverSelfUpdateProgress).toBe(true);
      // v2 recovery terminalizes running runs on restart, so continuation
      // stays unadvertised until the v2 runtime carries the markers.
      expect(withFd.capabilities.serverUpdateThreadContinuation).toBeUndefined();

      const withoutFd = yield* describeWith({ mode: "desktop" });
      expect(withoutFd.capabilities.serverSelfUpdate).toBe("desktop-managed");
      expect(withoutFd.capabilities.desktopAppUpdate).toBeUndefined();
      expect(withoutFd.capabilities.serverSelfUpdateProgress).toBeUndefined();
      expect(withoutFd.capabilities.serverUpdateThreadContinuation).toBeUndefined();

      const web = yield* describeWith({ mode: "web", desktopTelemetryControlFd: 5 });
      expect(web.capabilities.desktopAppUpdate).toBeUndefined();
    }),
  );

  it.effect("structures persisted environment id filesystem failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-error-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      const environmentIdPath = serverConfig.environmentIdPath;
      const tempPath = `${environmentIdPath}.tmp`;
      const methodByOperation = {
        check: "exists",
        read: "readFileString",
        write: "writeFileString",
      } as const;

      for (const operation of ["check", "read", "write"] as const) {
        const writeAttempts: string[] = [];
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: methodByOperation[operation],
          description: "permission denied",
          pathOrDescriptor: environmentIdPath,
        });
        const layerFailingFileSystem = FileSystem.layerNoop({
          exists: () =>
            operation === "check" ? Effect.fail(cause) : Effect.succeed(operation === "read"),
          readFileString: () => Effect.fail(cause),
          makeTempFileScoped: () => Effect.succeed(tempPath),
          writeFileString: (path) => {
            writeAttempts.push(path);
            return Effect.fail(cause);
          },
        });

        const error = yield* Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(Layer.merge(ServerConfig.layer(serverConfig), layerFailingFileSystem)),
            ),
          ),
          Effect.flip,
        );

        expect(isServerEnvironmentIdPersistenceError(error)).toBe(true);
        if (!isServerEnvironmentIdPersistenceError(error)) {
          throw error;
        }
        expect(error.operation).toBe(operation);
        expect(error.environmentIdPath).toBe(environmentIdPath);
        expect(error.cause).toBe(cause);
        expect(error.message).toBe(
          `Server environment ID ${operation} failed at '${environmentIdPath}'.`,
        );
        expect(writeAttempts).toEqual(operation === "write" ? [tempPath] : []);
      }
    }),
  );

  it.effect.each(["2026-10-20T21:13:43Z", undefined, "invalid"])(
    "forwards only valid embedded build time %s with the descriptor version",
    (startedAt) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        if (startedAt === undefined) delete buildMetadata.jonesBuildStartedAt;
        else buildMetadata.jonesBuildStartedAt = startedAt;
        const descriptor = yield* Effect.gen(function* () {
          return yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
        }).pipe(
          Effect.provide(layerServerEnvironment(baseDir)),
          Effect.ensuring(
            Effect.sync(() => {
              delete buildMetadata.jonesBuildStartedAt;
            }),
          ),
        );
        expect(descriptor.serverVersion).toBe(buildMetadata.version);
        expect(descriptor.jonesBuildStartedAt).toBe(
          startedAt === "invalid" ? undefined : startedAt,
        );
      }),
  );
});

const isServerEnvironmentIdPersistenceError = Schema.is(
  ServerEnvironment.ServerEnvironmentIdPersistenceError,
);
