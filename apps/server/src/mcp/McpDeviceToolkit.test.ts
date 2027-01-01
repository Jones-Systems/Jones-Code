import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
} from "@t3tools/contracts/device";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as DeviceDirectGrants from "../jones/device/DeviceDirectGrants.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import { agentDeviceQuickStart } from "./toolkits/device/handlers.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project:device-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(24);
new DataView(png.buffer).setUint32(0, 0x89504e47);
new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
new DataView(png.buffer).setUint32(12, 0x49484452);
new DataView(png.buffer).setUint32(16, 1206);
new DataView(png.buffer).setUint32(20, 2622);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${id}`);
  return Effect.gen(function* () {
    yield* projections.apply({
      id: EventId.make(`thread:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: EPOCH,
      payload: McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(id),
        projectId,
        title,
      }).thread,
    });
    yield* projections.apply({
      id: EventId.make(`run-${status}:${id}`),
      type: "run.updated",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: EPOCH,
        startedAt: EPOCH,
        completedAt: status === "completed" ? EPOCH : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });
};

const seedIdleThreadWithBackground = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  pendingBackgroundTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "command" | "background_task";
    readonly description?: string;
  }>,
) =>
  Effect.gen(function* () {
    yield* seedThread(projections, id, title, "completed");
    yield* projections.apply({
      id: EventId.make(`provider-thread:${id}`),
      type: "provider-thread.updated",
      threadId: id,
      driver: codexDriver,
      providerInstanceId: codexInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${id}`),
        driver: codexDriver,
        providerInstanceId: codexInstanceId,
        providerSessionId: null,
        appThreadId: id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const makeToolkitLayer = <SeedError = never>(
  deviceOverrides: Partial<DeviceService.DeviceService["Service"]>,
  seedExtraThreads: Effect.Effect<void, SeedError, ProjectionStore.ProjectionStoreV2> = Effect.void,
) => {
  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-device-toolkit-test-",
    name: "mcp-device-toolkit",
    environmentDescriptor: descriptorOf(environmentId, "Device Test"),
  });
  const layerDevices = Layer.effect(
    DeviceService.DeviceService,
    Effect.map(DeviceService.DeviceService, (real) =>
      DeviceService.DeviceService.of({ ...real, ...deviceOverrides }),
    ),
  ).pipe(
    Layer.provide(
      DeviceService.layer.pipe(
        Layer.provide(NetService.layer),
        Layer.provide(FetchHttpClient.layer),
        // Jones: device sessions issue direct grants over the real session store.
        Layer.provide(
          DeviceDirectGrants.layer.pipe(
            Layer.provide(SessionStore.layer),
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(environmentId),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedThread(projections, threadId, threadId, "running");
      yield* seedExtraThreads;
    }),
  );
  return McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSeed),
    Layer.provideMerge(layerDevices),
    Layer.provideMerge(layerSupport),
  );
};

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const defaultDeviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(readiness),
  prepareAgentLauncher: Effect.void,
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),
  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  agentClaims: () => Effect.succeed([]),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
};

const layerTest = makeToolkitLayer(defaultDeviceOverrides);

it("routes app interaction through typed tools and keeps the launcher for other actions", () => {
  const command = "/fixture path/agent-device";
  const quickStart = agentDeviceQuickStart(
    {
      hostId: "local",
      id: DeviceId.make("iphone"),
      platform: "ios",
      name: "Test iPhone",
      version: "27.0",
      booted: true,
      physical: false,
    },
    command,
    undefined,
    "darwin",
  );
  expect(quickStart).toMatch(
    /Use device_open_app.*\nUse device_snapshot.*device_press.*device_fill.*device_scroll.*device_screenshot/,
  );
  expect(quickStart).toContain(`'${command}' open <bundle-or-package-id> <deep-link-url>`);
  expect(quickStart).not.toMatch(/agent-device' (?:snapshot|press|fill|scroll|screenshot) /);
});

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual([
        "device_close",
        "device_fill",
        "device_list",
        "device_open",
        "device_open_app",
        "device_press",
        "device_screenshot",
        "device_scroll",
        "device_snapshot",
      ]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toEqual({
        command:
          "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(opened.structuredContent).toEqual({
        device,
        agentDevice: openedContent.agentDevice,
        quickStart: openedContent.quickStart,
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} open <bundle-or-package-id> <deep-link-url>`,
      );
      expect(openedContent.quickStart).toContain("device_screenshot to look at the screen");
      // agent-device drops the path given to `record start`; without one on `record stop` the video
      // lands in the agent's current folder.
      expect(openedContent.quickStart).toMatch(/record stop \S+/);
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
      // The agent can't see Settings, and a running session keeps the capabilities it started with,
      // so the error says where the user turns access on and when it applies.
      expect(denied.content).toEqual([
        {
          type: "text",
          text: "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

const otherThreadId = ThreadId.make("other-thread");

it.effect("denies typed input from another thread and hides it from outside clients", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = server
      .callTool({
        name: "device_fill",
        arguments: { hostId: "local", deviceId: "UDID-1", ref: "@e1", text: "hello" },
      })
      .pipe(Effect.provideService(McpSchema.McpServerClient, client));
    const scope = invocation(["device"]);
    const foreign = yield* call.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scope,
        thread: { ...scope.thread, threadId: otherThreadId },
      }),
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.content).toEqual([
      { type: "text", text: "Device UDID-1 is not open in this thread. Call device_open first." },
    ]);
    const denied = yield* call.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation([])),
    );
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({
      text: expect.stringContaining("Agent device access is turned off"),
    });
    const outside = yield* call.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scope,
        thread: undefined,
        client: { sessionId: "outside", label: "External", access: "full-access" },
      }),
      Effect.flip,
    );
    expect(outside.message).toContain("Tool 'device_fill' not found");
  }).pipe(
    // Jones: the tool now resolves the calling thread first, so the foreign caller must exist.
    Effect.provide(
      makeToolkitLayer(
        defaultDeviceOverrides,
        Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
          seedThread(projections, otherThreadId, otherThreadId, "running"),
        ),
      ),
    ),
  ),
);

it.effect("rejects unavailable agent access before booting or opening a device", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeToolkitLayer({
        list: Effect.succeed(state),
        agentReadinessIfSupported: () =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: "local",
              reason: "Agent access is disabled.",
            }),
          ),
        open: () => Effect.die("Must not boot or register a device when agent access fails"),
      }),
    ),
  ),
);

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID" };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });

  const run = <A, E, SeedError = never>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
    seedExtraThreads: Effect.Effect<
      void,
      SeedError,
      ProjectionStore.ProjectionStoreV2
    > = Effect.void,
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const deviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
      state: Effect.succeed(multiHostState),
      list: Effect.succeed({ ...multiHostState, sessions }),
      agentReadinessIfSupported: () => Effect.succeed(readiness),
      prepareAgentLauncher: Effect.void,
      open: (input) =>
        Effect.sync(() => {
          opened.push({ hostId: input.hostId ?? "local", deviceId: input.deviceId });
          return session(input.hostId ?? "local", input.deviceId, input.platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      agentClaims: () => Effect.succeed([]),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    };
    const call = (name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return program({ opened, closed, call }).pipe(
      Effect.scoped,
      Effect.provide(makeToolkitLayer(deviceOverrides, seedExtraThreads)),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");

  const localOpen = { hostId: device.hostId, deviceId: device.id };
  const macOpen = { hostId: macIphone.hostId, deviceId: macIphone.id };

  it.effect("lists open devices for the current thread", () =>
    run(
      [
        openSession,
        session(macIphone.hostId, macIphone.id, macIphone.platform),
        {
          ...session(macPixel.hostId, macPixel.id, macPixel.platform),
          threadId: ThreadId.make("other-thread"),
        },
      ],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_list", {});
          expect(result.structuredContent).toHaveProperty("open", [localOpen, macOpen]);
        }),
    ),
  );

  it.effect("opens a device on another host, listing only when it is not already known", () => {
    let lists = 0;
    return run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const known = yield* call("device_open", { deviceId: "MAC-UDID", hostId: "MAC MINI" });
          expect(known.isError).toBe(false);
          expect(lists).toBe(0);

          const byId = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(byId.isError).toBe(false);
          const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
          expect(byLabel.isError).toBe(false);
          expect(lists).toBe(2);
          expect(opened).toEqual([macOpen, macOpen, macOpen]);
        }),
      {
        list: Effect.sync(() => {
          lists += 1;
          return multiHostState;
        }),
      },
    );
  });

  it.effect(
    "frees a device from a thread that stopped running and names one that is still running",
    () => {
      const idle = ThreadId.make("thread-idle");
      const gone = ThreadId.make("thread-deleted");
      const running = ThreadId.make("thread-running");
      const waking = ThreadId.make("thread-waking");
      const released: Array<string> = [];
      return run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(false);
            expect(released).toEqual([idle, gone]);
            const { quickStart } = result.structuredContent as { quickStart: string };
            expect(quickStart.split("\n")[0]).toBe(
              "Threads 'Fix login' (thread-running), 'Nightly check' (thread-waking) also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.",
            );
          }),
        {
          agentClaims: (opened) =>
            Effect.succeed(
              [idle, gone, running, waking].map((holder) => ({
                ...session(opened.hostId, opened.deviceId, "ios"),
                threadId: holder,
              })),
            ),
          releaseIdleClaim: (claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) released.push(claim.threadId);
                }),
              ),
            ),
        },
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // A dev server left running does not keep the device.
          yield* seedIdleThreadWithBackground(projections, idle, "Idle thread", [
            { kind: "command", taskId: "task-1", description: "vp run dev" },
          ]);
          // A scheduled wakeup resumes the thread, so it keeps the device.
          yield* seedIdleThreadWithBackground(projections, waking, "Nightly check", [
            { kind: "background_task", taskId: "claude-scheduled-wakeup" },
          ]);
          yield* seedThread(projections, running, "Fix login", "running");
        }),
      );
    },
  );

  it.effect.each([
    { holder: "finished", holderStatus: "completed", joins: false, refused: false },
    { holder: "is running", holderStatus: "running", joins: false, refused: true },
    {
      holder: "starts during launcher setup",
      holderStatus: "running",
      joins: true,
      refused: true,
    },
  ] as const)(
    "lets a thread with the device open use it only when the holder $holder (refused: $refused)",
    ({ holderStatus, joins, refused }) => {
      const claim = {
        ...session("mac-mini", "MAC-UDID", "ios"),
        threadId: ThreadId.make("holder"),
      };
      let claims = joins ? [] : [claim];
      let launchers = 0;
      return run(
        [session("mac-mini", "MAC-UDID", "ios")],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_press", { ref: "@e1" });
            expect(text(result)).toContain(
              refused ? "Another thread has a claim" : "The device session closed or changed",
            );
            expect(launchers).toBe(joins || !refused ? 1 : 0);
            expect(claims).toEqual(refused ? [claim] : []);
          }),
        {
          agentClaims: () => Effect.sync(() => claims),
          releaseIdleClaim: (_claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) claims = [];
                }),
              ),
            ),
          // No launcher ends the call before it could spawn agent-device.
          agentLauncher: () =>
            Effect.sync(() => {
              launchers++;
              if (!joins) return Option.none();
              claims = [claim];
              return Option.some("/state/device/targets/thread-device/agent-device");
            }),
        },
        Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
          seedThread(projections, claim.threadId, "Holder", holderStatus),
        ),
      );
    },
  );

  // Jones: a secretRef is a handle, not the secret, and must never reach a device or come back.
  it.effect("refuses a secretRef anywhere in a device tool's input without repeating it", () => {
    let launchers = 0;
    return run(
      [session("mac-mini", "MAC-UDID", "ios")],
      ({ opened, closed, call }) =>
        Effect.gen(function* () {
          const hex = "0123456789abcdef".repeat(2);
          const ref = `secret-ref:${hex}`;
          for (const [name, args] of [
            ["device_fill", { ref: "@e1", text: ref }],
            ["device_fill", { ref: "@e1", text: `token ${ref.toUpperCase()} end` }],
            ["device_fill", { ref: "@e1", text: encodeURIComponent(ref) }],
            ["device_open", { deviceId: ref }],
            ["device_list", { hostId: ref }],
            ["device_snapshot", { deviceId: ref }],
            ["device_screenshot", { hostId: ref }],
            ["device_close", { deviceId: ref }],
            // These would fail decoding, whose error can quote a value or an argument's name.
            ["device_fill", { ref, text: "hello" }],
            ["device_fill", { ref: "@e1", text: { value: ref } }],
            ["device_fill", { ref: "@e1", text: "hello", [ref]: true }],
            ["device_press", { ref }],
            ["device_open_app", { appId: ref }],
            ["device_scroll", { direction: ref }],
          ] as const) {
            const outcome = yield* call(name, args).pipe(Effect.result);
            const shown = Result.isFailure(outcome)
              ? `${outcome.failure.message} ${JSON.stringify(outcome.failure)}`
              : JSON.stringify(outcome.success);
            expect(shown, name).toContain("contains a secretRef");
            expect(shown.toLowerCase(), name).not.toContain(hex);
            if (Result.isSuccess(outcome)) expect(outcome.success.isError, name).toBe(true);
          }
          expect({ launchers, opened, closed }).toEqual({ launchers: 0, opened: [], closed: [] });
          // Text that only mentions the prefix, or a different length of hex, is ordinary text.
          for (const ordinary of ["Paste your secret-ref: here", `secret-ref:${hex}0`]) {
            const typed = yield* call("device_fill", { ref: "@e1", text: ordinary });
            expect(text(typed)).toContain("The device session closed or changed");
          }
          expect(launchers).toBe(2);
        }),
      {
        // No launcher ends an accepted call before it could spawn agent-device.
        agentLauncher: () =>
          Effect.sync(() => {
            launchers++;
            return Option.none();
          }),
      },
    );
  });

  it.effect("does not boot or open a device when the agent-device client cannot be installed", () =>
    run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(result.isError).toBe(true);
          expect(opened).toEqual([]);
        }),
      {
        prepareAgentLauncher: Effect.fail(
          new DeviceOperationError({
            operation: "install agent CLI",
            reason: "command_failed",
            cause: new Error("npm failed"),
          }),
        ),
      },
    ),
  );

  it.effect("writes a Windows launcher path as a PowerShell command", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { platform: "android", hostId: "local" });
          const { quickStart } = result.structuredContent as { quickStart: string };
          expect(quickStart).toContain(
            "  & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' alert accept",
          );
        }),
      {
        agentLauncher: () =>
          Effect.succeedSome("C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd"),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("fails the open scope before reporting a launcher setup failure", () => {
    const exits: string[] = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(result.isError).toBe(true);
          expect(exits).toEqual(["Failure"]);
        }),
      {
        open: (input, context) =>
          Effect.gen(function* () {
            if (!context?.failureScope) return yield* Effect.die("Missing device open scope");
            yield* Scope.addFinalizerExit(context.failureScope, (exit) =>
              Effect.sync(() => {
                exits.push(exit._tag);
              }),
            );
            return session(input.hostId ?? "local", input.deviceId, input.platform);
          }),
        agentLauncher: () => Effect.succeedNone,
      },
    );
  });

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual(["emulator-5554", "emulator-5554"]);
        }),
      {
        open: (input) =>
          Effect.succeed(session(input.hostId ?? "local", "emulator-5554", "android")),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return { agentDeviceId: target.deviceId, session: "thread-device", args: [] };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("closes the canonical emulator target when the caller uses its AVD name", () => {
    const emulator = {
      ...session("mac-mini", "emulator-5554", "android"),
      openedAs: DeviceId.make("Pixel_API_35"),
    };
    return run(
      [emulator],
      ({ call, closed }) =>
        Effect.gen(function* () {
          const result = yield* call("device_close", { deviceId: emulator.openedAs });
          expect(result.isError).toBe(false);
          expect(closed).toEqual([{ hostId: emulator.hostId, deviceId: emulator.deviceId }]);
        }),
      {
        locateSession: (input) =>
          input.deviceId === emulator.openedAs ? Effect.succeedSome(emulator) : Effect.succeedNone,
      },
    );
  });

  it.effect("advises calling device_list when locateDevice or open reports a listing failure", () =>
    Effect.gen(function* () {
      const listFailure = new DeviceService.DeviceListFailedError({
        deviceId: DeviceId.make("Medium_Phone"),
        hosts: [{ id: "local", label: "This machine", detail: "hub unreachable" }],
      });
      const expected =
        "Device Medium_Phone is not in the last device list, and listing devices failed on This machine (hub unreachable). Call device_list to retry.";
      yield* run(
        [],
        ({ opened, call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "Medium_Phone" });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
            expect(opened).toEqual([]);
          }),
        { locateDevice: () => Effect.fail(listFailure) },
      );
      yield* run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", {
              deviceId: "Pixel_10",
              hostId: "local",
            });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
          }),
        {
          open: () =>
            Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "request_failed",
                cause: listFailure,
              }),
            ),
        },
      );
    }),
  );
  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect("reports a screenshot failure when the PNG has no valid pixel dimensions", () => {
    const invalidPng = png.slice();
    new DataView(invalidPng.buffer).setUint32(16, 0);
    return run(
      [openSession],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_screenshot", {});
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("invalid pixel dimensions");
          expect(result.content.map((entry) => entry.type)).toEqual(["text"]);
        }),
      { screenshot: () => Effect.succeed({ device, png: invalidPng }) },
    );
  });

  it.effect.each(["request_failed", "hub_rejected"] as const)(
    "points a %s screenshot at the bound agent-device command",
    (reason) =>
      run(
        [session("mac-mini", "MAC-UDID", "ios")],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(true);
            expect(text(result)).toMatch(/agent-device.*screenshot/);
          }),
        {
          screenshot: () =>
            Effect.fail(
              new DeviceOperationError({ operation: "screenshot", reason, cause: "hub failure" }),
            ),
        },
      ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );
});
