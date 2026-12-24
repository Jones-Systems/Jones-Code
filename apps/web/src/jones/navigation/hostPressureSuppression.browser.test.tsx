import { RegistryContext } from "@effect/atom-react";
import {
  type EnvironmentPresentation,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  hostPressureCulprit,
  hostPressureWarningKinds,
} from "@t3tools/contracts/resourceTelemetry";
import { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ComponentProps } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { NonSortableThreadRow } from "../../components/sidebar/SidebarThreadRow";
import { SidebarProvider } from "../../components/ui/sidebar";
import { ToastProvider } from "../../components/ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  environmentHostPressureAtom,
  environmentPresentations,
  environmentSummaries,
  hasMcpFailuresAtom,
} from "../../state/presentation";
import { makeThreadFixture } from "../../test-fixtures";
import { JonesSidebarUtilityMenu } from "./JonesSidebarUtilityMenu";

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

function makeSeededEnvironment(environmentId: EnvironmentId, threadId: ThreadId) {
  const pressure: HostPressure = {
    ...CALM_HOST_PRESSURE,
    memory: "elevated",
    macOSMemory: { since: 1_000, agentBytes: 1_130_000_000 },
    heaviestAgents: [
      {
        threadId,
        agent: "claude",
        memoryBytes: 240_000_000,
        cpuCores: null,
      },
    ],
    severeSince: { memory: 1_000 },
  };
  const config = decodeServerConfig({
    environment: {
      environmentId,
      label: "Malcolm’s MacBook Pro",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.16",
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: { hostPressure: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace/jones",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    hostPressure: pressure,
  });
  const entry: ConnectionCatalogEntry = {
    enabled: true,
    profile: Option.none(),
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Malcolm’s MacBook Pro",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    }),
  };
  const presentation: EnvironmentPresentation = {
    entry,
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: config,
    refusedRouteIds: [],
  };
  return { config, pressure, presentation };
}

function threadRowProps(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ComponentProps<typeof NonSortableThreadRow> {
  const noop = () => undefined;
  return {
    thread: makeThreadFixture({
      environmentId,
      id: threadId,
      title: "Find Dad Photos by Face",
      branch: null,
      worktreePath: null,
    }),
    variant: "card",
    variantAction: "settle",
    settlementSupported: false,
    snoozeSupported: false,
    pinningSupported: false,
    multiplePullRequestsSupported: false,
    isPinned: false,
    dropVerb: null,
    dragOverPinned: false,
    sweepAction: null,
    snoozedUntil: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    readOpensPullRequestsInRightPanel: () => false,
    jumpLabel: null,
    environmentLabel: "Malcolm’s MacBook Pro",
    environmentMachine: "laptop",
    project: null,
    projectDisplayName: null,
    providerEntryByInstanceId: new Map(),
    timestampFormat: "locale",
    onThreadClick: noop,
    onThreadActivate: noop,
    onStartRename: noop,
    onRenameTitleChange: noop,
    onCommitRename: noop,
    onCancelRename: noop,
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: noop,
    onSettle: noop,
    onActionSweepStart: noop,
    onUnsettle: noop,
    onSnooze: noop,
    onUnsnooze: noop,
    onUnpin: noop,
    onAcknowledgeWoke: noop,
  };
}

it("never mounts sidebar host-pressure warnings or thread culprit icons under macOS low-memory pressure", async () => {
  const environmentId = EnvironmentId.make("macbook-pro");
  const threadId = ThreadId.make("culprit-thread");
  const { config, pressure, presentation } = makeSeededEnvironment(environmentId, threadId);

  // Confirm the seeded sample would have triggered both the footer warning and thread culprit icon.
  expect(hostPressureWarningKinds(pressure)).toEqual(["memory"]);
  expect(hostPressureCulprit(pressure, threadId)?.threadId).toBe(threadId);

  const seeded = { skipInitialRun: true };
  const registry = AtomRegistry.make({
    initialValues: [
      [connectionAtomRuntime.layer, Layer.effectContext(Effect.never), seeded],
      [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }, seeded],
      [environmentCatalog.networkStatusValueAtom, "online", seeded],
      [environmentPresentations.serverConfigsAtom, new Map([[environmentId, config]]), seeded],
      [
        environmentPresentations.presentationsAtom,
        new Map([[environmentId, presentation]]),
        seeded,
      ],
      [environmentPresentations.providersByEnvironmentAtom, new Map(), seeded],
      [environmentHostPressureAtom, new Map([[environmentId, pressure]]), seeded],
      [environmentSummaries.pullRequestsSupportedAtom, false, seeded],
      [environmentSummaries.connectedEnvironmentIdsAtom, [environmentId], seeded],
      [hasMcpFailuresAtom, false, seeded],
    ],
  });

  try {
    registry.mount(connectionAtomRuntime);
    registry.mount(environmentCatalog.catalogValueAtom);
    registry.mount(environmentCatalog.networkStatusValueAtom);
    registry.mount(environmentPresentations.serverConfigsAtom);
    registry.mount(environmentPresentations.presentationsAtom);
    registry.mount(environmentPresentations.providersByEnvironmentAtom);
    registry.mount(environmentHostPressureAtom);
    registry.mount(environmentSummaries.pullRequestsSupportedAtom);
    registry.mount(environmentSummaries.connectedEnvironmentIdsAtom);
    registry.mount(hasMcpFailuresAtom);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <SidebarProvider>
            <div>
              <ul>
                <NonSortableThreadRow {...threadRowProps(environmentId, threadId)} />
              </ul>
              <JonesSidebarUtilityMenu />
            </div>
          </SidebarProvider>
        </ToastProvider>
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Settings" })).toBeVisible();
    await expect.element(screen.getByText("Find Dad Photos by Face")).toBeVisible();
    expect(screen.container.querySelector("[data-host-pressure]")).toBeNull();
    expect(
      screen.container.querySelector(`[data-testid="sidebar-host-pressure-${threadId}"]`),
    ).toBeNull();
    await expect
      .element(page.getByRole("button", { name: /low on memory/i }))
      .not.toBeInTheDocument();
  } finally {
    registry.dispose();
  }
});
