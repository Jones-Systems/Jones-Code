import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type HostResourcesSnapshot,
  type JonesInstallDiagnosticsReport,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";
import * as Stream from "effect/Stream";

import { InstallDiagnostics } from "../../../jones/updates/diagnostics.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
  readonly disk?: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes">;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(McpSignIn.McpSignIn)({
      // Saves as settings would; sign-in cleanup is McpSignIn's own concern, tested there.
      saveServer: ({ name, config }) =>
        overrides.updateSettings === undefined
          ? Effect.die("updateSettings not mocked")
          : overrides.updateSettings({ mcpServers: { [name]: config } }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        ...(overrides.disk ?? { diskFreeBytes: 812e9, diskTotalBytes: 2e12 }),
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

const readEnvironment = (disk?: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes">) =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const output = (yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1);
    expect(output?.isFailure).toBe(false);
    const result = output?.result as Tool.Success<
      typeof EnvironmentToolkit.tools.t3_environment_read
    >;
    const encoded = output?.encodedResult as typeof result;
    // The machine load a caller receives on the wire is what the handler returned.
    expect(encoded.machine).toEqual(result.machine);
    return { ...result, encoded };
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            ...(disk === undefined ? {} : { disk }),
          }),
        ),
      ),
    ),
  );

it.effect("t3_environment_read reports the disk's total size and free share", () =>
  Effect.gen(function* () {
    expect((yield* readEnvironment()).machine).toEqual({
      pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
      cpuCount: 16,
      cpuUsedPercent: 93,
      memoryAvailableGb: 3.3,
      memoryTotalGb: 64,
      diskFreeGb: 812,
      diskTotalGb: 2000,
      diskFreePercent: 40.6,
    });
  }),
);

it.effect("t3_environment_read leaves the disk share unknown rather than guessing it", () =>
  Effect.gen(function* () {
    const disk = (input: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes">) =>
      readEnvironment(input).pipe(
        Effect.map(({ machine }) => ({
          diskFreeGb: machine?.diskFreeGb,
          diskTotalGb: machine?.diskTotalGb,
          diskFreePercent: machine?.diskFreePercent,
        })),
      );
    // A volume that reports no blocks has no share to divide out.
    expect(yield* disk({ diskFreeBytes: 0, diskTotalBytes: 0 })).toEqual({
      diskFreeGb: 0,
      diskTotalGb: null,
      diskFreePercent: null,
    });
    // statfs failed or timed out on every volume.
    expect(yield* disk({ diskFreeBytes: null, diskTotalBytes: null })).toEqual({
      diskFreeGb: null,
      diskTotalGb: null,
      diskFreePercent: null,
    });
    // A snapshot from before the total was sampled.
    expect(yield* disk({})).toEqual({
      diskFreeGb: null,
      diskTotalGb: null,
      diskFreePercent: null,
    });
    expect(yield* disk({ diskFreeBytes: null, diskTotalBytes: 500e9 })).toEqual({
      diskFreeGb: null,
      diskTotalGb: 500,
      diskFreePercent: null,
    });
    // More available blocks than blocks is clamped to a full volume, never above 100.
    expect(yield* disk({ diskFreeBytes: 3e9, diskTotalBytes: 2e9 })).toEqual({
      diskFreeGb: 3,
      diskTotalGb: 2,
      diskFreePercent: 100,
    });
    expect(yield* disk({ diskFreeBytes: 1, diskTotalBytes: 2e12 })).toEqual({
      diskFreeGb: 0,
      diskTotalGb: 2000,
      diskFreePercent: 0,
    });
  }),
);

it.effect("t3_environment_read still decodes a reply from a server without the disk share", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(
      EnvironmentToolkit.tools.t3_environment_read.successSchema,
    );
    const { encoded } = yield* readEnvironment();
    const { diskTotalGb: _total, diskFreePercent: _percent, ...older } = encoded.machine!;
    expect((yield* decode({ ...encoded, machine: older })).machine).toEqual(older);
    const { machine: _machine, ...oldest } = encoded;
    expect(yield* decode(oldest)).not.toHaveProperty("machine");
  }),
);

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                docs: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
              projectSettingsOverrides: {
                [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
              },
            },
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("reads local install status and forwards an exact environment target once", () => {
  const mini = EnvironmentId.make("diagnostics-mini");
  const calls: unknown[] = [];
  const report = (hostId: EnvironmentId): JonesInstallDiagnosticsReport => ({
    schema: 1,
    capturedAt: "2026-12-08T12:00:00Z",
    source: "live",
    warnings: [],
    host: { environmentId: hostId, platform: "darwin", architecture: "arm64" },
    updateState: null,
    fleet: null,
    preparationJobs: [],
    operations: [],
  });
  const effects = Layer.mergeAll(
    layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
    Layer.succeed(InstallDiagnostics, {
      read: (params, access) =>
        Effect.sync(() => {
          calls.push(["local", params, access.fenced]);
          return report(environmentId);
        }),
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: <T extends Tool.Any>(
        _scope: McpInvocationContext.McpInvocationScope,
        tool: T,
        id: EnvironmentId,
        params: Tool.Parameters<T>,
      ) =>
        Effect.sync(() => {
          calls.push([tool.name, id, params]);
          expect(tool.name).toBe("t3_install_status");
          return report(id) as Tool.Success<T>;
        }),
    }),
  );
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const run = (params: Parameters<typeof toolkit.handle<"t3_install_status">>[1]) =>
      toolkit.handle("t3_install_status", params).pipe(Stream.unwrap, Stream.runCollect);
    expect((yield* run({ includePlan: false })).at(-1)?.result).toEqual(report(environmentId));
    expect((yield* run({ environmentId: mini })).at(-1)?.result).toEqual(report(mini));
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const linked = {
      ...scope,
      thread: undefined,
      client: {
        sessionId: "linked-fixture",
        label: "Peer",
        access: "full-access" as const,
        linked: true,
      },
    };
    const blocked = yield* Effect.result(
      run({ environmentId: mini }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, linked),
      ),
    );
    expect(JSON.stringify(blocked)).toContain("cannot forward this read again");
    yield* run({ device: "Mini" }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, linked),
    );
    expect(calls).toEqual([
      ["local", { includePlan: false }, false],
      ["t3_install_status", mini, { environmentId: mini }],
      ["local", { device: "Mini" }, true],
    ]);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(effects),
      ),
    ),
  );
});

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});
