/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  JonesInstallDiagnosticsReport,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  CALM_HOST_PRESSURE,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { InstallDiagnostics } from "../../../jones/updates/diagnostics.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    /** Jones: a fixed machine sample instead of this host's. */
    readonly hostResources?: {
      readonly disk?: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes">;
    };
    /** Jones: services that replace the base layer's, such as install diagnostics. */
    readonly services?: Layer.Layer<InstallDiagnostics | PeerForwarding.PeerForwarding>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  const layerHostResources =
    overrides.hostResources === undefined
      ? HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        )
      : Layer.mock(HostResources.HostResources)({
          read: Effect.succeed({
            sampledAt: 0,
            cpuUtilization: 0.934,
            cpuCount: 16,
            availableMemoryBytes: 3.26e9,
            totalMemoryBytes: 64e9,
            ...(overrides.hostResources.disk ?? { diskFreeBytes: 812e9, diskTotalBytes: 2e12 }),
          }),
          readPressure: Effect.succeed({
            ...CALM_HOST_PRESSURE,
            memory: "severe",
            cpu: "elevated",
          }),
        });
  const layerServices = Layer.mergeAll(
    layerSignIn,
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
    layerHostResources,
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      overrides.services === undefined
        ? layerServices
        : Layer.merge(layerServices, overrides.services),
    ),
  );
};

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
  }).pipe(Effect.provide(layerEnvironment({ hostResources: disk === undefined ? {} : { disk } })));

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
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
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
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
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
      layerEnvironment({
        settings: {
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
      }),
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
  const services = Layer.mergeAll(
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
  }).pipe(Effect.provide(layerEnvironment({ services })));
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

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
