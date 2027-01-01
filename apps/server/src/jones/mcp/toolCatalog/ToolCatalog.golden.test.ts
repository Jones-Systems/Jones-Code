/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Reads the pinned catalog; regeneration writes it.
import * as NodeFS from "node:fs";
import { LaunchNotices } from "../../../mcp/LaunchNotices.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { AssetSigner } from "../../../assets/AssetSigner.ts";
import { ServerSecretStore } from "../../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../../config.ts";
import { DeviceService } from "../../../device/DeviceService.ts";
import { EnvironmentThemeService } from "../../../environmentTheme.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { FeedbackStore } from "../../../feedback/FeedbackStore.ts";
import { GitManager } from "../../../git/GitManager.ts";
import { GitWorkflowService } from "../../../git/GitWorkflowService.ts";
import { IssueService } from "../../../issue/IssueService.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../../../mcp/PreviewAutomationBroker.ts";
import * as ToolFailures from "../../../mcp/ToolFailures.ts";
import { McpSignIn } from "../../../mcpApps/McpSignIn.ts";
import * as Receipts from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessions from "../../../orchestration-v2/ProviderSessionManager.ts";
import { ThreadImportService } from "../../../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../../../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../../../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../../../orchestration-v2/ThreadViewers.ts";
import * as HandoffTestkit from "../handoffUnused.testkit.ts";
import { PeerForwarding } from "../../../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../../../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../../../peer/PeerLinks.ts";
import { RemoteDelegation } from "../../../peer/RemoteDelegation.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import { PreviewManager } from "../../../preview/Manager.ts";
import { PreviewBrowser } from "../../../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../../../project/ProjectCloneTracker.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../../../project/ProjectSetupScriptRunner.ts";
import { DocumentText } from "../../../provider/DocumentText.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { PullRequestReviewGuideService } from "../../../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../../../pullRequest/PullRequestService.ts";
import { HomeWidgetService } from "../../../homeWidgets.ts";
import { PullRequestSyncReactor } from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import { HostResources } from "../../../resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "../../../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../../secrets/SecretRequests.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { SourceControlRepositoryService } from "../../../sourceControl/SourceControlRepositoryService.ts";
import { StorageCleanup } from "../../../storageCleanup.ts";
import { UsageLimitSources } from "../../../usage/UsageLimitSources.ts";
import { GitVcsDriver } from "../../../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../../../vcs/VcsStatusBroadcaster.ts";
import { Workflows } from "../../../workflows/Workflows.ts";
import { TaskFolders } from "../../../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../../../workspace/WorkspaceFolders.ts";
import * as ConversationPolicy from "../../conversationWorkspace/ConversationPolicy.ts";
import { GuardHoldService } from "../../destructiveGuardHold/GuardHoldService.ts";
import { DispatcherSlotService } from "../../dispatcher/DispatcherSlotService.ts";
import * as SupersededTerminalTrace from "../../orchestration/SupersededTerminalTrace.ts";
import * as ReceiverInspection from "../../remoteAdmissionIntegration/Inspection.ts";
import * as ReceiverProtocol from "../../remoteAdmissionIntegration/protocolTools.ts";
import * as RemoteAdmissionIntake from "../../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as RequestManagement from "../../remoteAdmissionIntegration/RequestManagement.ts";
import * as DelegatedLaunchCancellation from "../../remoteDelegation/LaunchCancellation.ts";
import * as DelegatedTaskStop from "../../remoteDelegation/StopIngress.ts";
import { unusedCorePorts } from "../../testing/UnusedCorePorts.testkit.ts";
import {
  SUMS_FILE,
  canonicalJson,
  flipLastByte,
  renderSums,
  sha256Hex,
  verifySums,
} from "../../testing/PinnedFixtures.testkit.ts";
import * as ThreadSelfConfiguration from "../../threadConfiguration/ThreadSelfConfiguration.ts";
import { ThreadChecklistService } from "../../threadChecklists/ThreadChecklistService.ts";
import * as WorkstreamFleetPeerTools from "../../workstreams/personal/fleetPeerTools.ts";
import * as SidebarProfiles from "../../sidebarProfiles/service.ts";
import * as PersonalWorkstreams from "../../workstreams/personal/service.ts";

/**
 * W11 GOLD-4. Every tool the `t3-code` MCP server registers, with the SHA-256 of its advertised
 * input schema, is pinned in golden/tool-catalog.ndjson. A renamed, dropped or added tool, a
 * changed input schema or a changed visibility fails here until the golden is regenerated and
 * reviewed. golden/PROVENANCE.md owns the regeneration rule.
 */
const directory = new URL("./golden/", import.meta.url);
const MANIFEST = "tool-catalog.ndjson";
const PROVENANCE = "PROVENANCE.md";
const CATALOG_SCHEMA = "jones.mcp-tool-catalog/v1";
const WRITE_ENV = "JONES_MCP_TOOL_CATALOG_WRITE";
const writing = process.env[WRITE_ENV] === "1";
const inCi = (process.env.CI ?? "") !== "" && process.env.CI !== "false" && process.env.CI !== "0";

// Registration only stores tool definitions, so no handler service is ever called. Every
// optional service a conditional registration waits for is present, so the catalog is the
// largest one a server can offer.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(ReceiverInspection.ReceiverInspection)({}),
  Layer.mock(ReceiverProtocol.ReceiverPeerProtocol)({}),
  Layer.mock(RequestManagement.RequestManagement)({}),
  Layer.mock(DispatcherSlotService)({}),
  Layer.mock(GuardHoldService)({}),
  Layer.mock(ThreadSelfConfiguration.ThreadSelfConfiguration)({}),
  Layer.mock(ThreadChecklistService)({}),
  Layer.mock(AssetSigner)({}),
  Sqlite.layerMemory,
  Layer.mock(Receipts.CommandReceiptStoreV2)({}),
  Layer.mock(EventSink.EventSinkV2)({ supersededTerminalTrace: SupersededTerminalTrace.make() }),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(ProviderSessions.ProviderSessionManagerV2)({}),
  Layer.mock(RemoteAdmissionIntake.RemoteAdmissionIntake)({
    isLiveClaim: () => false,
    register: () => {},
  }),
  Layer.mock(SidebarProfiles.SidebarProfiles)({}),
  Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({ ...unusedCorePorts() }),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderInstanceRegistry)({ getCatalogSource: () => undefined }),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(UsageLimitSources)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(PullRequestSyncReactor)({}),
  Layer.mock(HomeWidgetService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(LaunchNotices)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(FeedbackStore)({}),
  Sqlite.layerMemory,
  // The fleet checkpoint toolkit registers only when the owner configured its controller.
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        fleetCheckpoint: {
          executable: "/opt/fleet/checkpoint",
          arguments: [],
          binding: "/opt/fleet/binding.json",
          cwd: "/opt/fleet",
          controllerId: "tool-catalog-golden",
        },
      };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tool-catalog-golden-" })),
  ),
  Layer.mock(ConversationPolicy.ConversationPolicy)({
    ownsPath: () => false,
    registerTurnAttachment: () => Effect.void,
  }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(StorageCleanup)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  HandoffTestkit.layerUnused,
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  ThreadViewers.layer,
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/**
 * The registrations of `McpHttpServer.layer`. That layer also needs the HTTP transport, so this
 * mirrors its list; the composition test below fails when the two differ.
 */
const SERVER_REGISTRATIONS = [
  "layerTools",
  "layerWorkstreamFleetPeerTools",
  "toolkitRegistration(DelegatedLaunchCancellation.toolkit,DelegatedLaunchCancellation.handlers)",
  "toolkitRegistration(DelegatedTaskStop.toolkit,DelegatedTaskStop.handlers)",
  "layerToolSearch",
  // Events, not tools.
  "layerMilestoneEvents",
] as const;

const layerCatalog = Layer.mergeAll(
  McpHttpServer.layerTools,
  McpHttpServer.toolkitRegistration(
    WorkstreamFleetPeerTools.toolkit,
    WorkstreamFleetPeerTools.handlers,
  ),
  McpHttpServer.toolkitRegistration(
    DelegatedLaunchCancellation.toolkit,
    DelegatedLaunchCancellation.handlers,
  ),
  McpHttpServer.toolkitRegistration(DelegatedTaskStop.toolkit, DelegatedTaskStop.handlers),
  McpHttpServer.layerToolSearch,
).pipe(
  Layer.provide(ToolFailures.layer),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

interface CatalogEntry {
  readonly name: string;
  /** SHA-256 of the advertised input schema as canonical JSON. */
  readonly inputSchemaSha256: string;
  /** Which callers are offered it: the `McpSchema.EnabledWhen` predicate, or `always`. */
  readonly enabledWhen: string;
}

const catalogLines = (entries: ReadonlyArray<CatalogEntry>) => [
  canonicalJson({ schema: CATALOG_SCHEMA, tools: entries.length }),
  ...entries.map((entry) => canonicalJson(entry)),
];
const renderManifest = (entries: ReadonlyArray<CatalogEntry>) =>
  catalogLines(entries)
    .map((line) => `${line}\n`)
    .join("");

const readCatalog = Effect.gen(function* () {
  const server = yield* McpServer.McpServer;
  return server.tools
    .map(({ tool, annotations }): CatalogEntry => ({
      name: tool.name,
      inputSchemaSha256: sha256Hex(canonicalJson(tool.inputSchema)),
      enabledWhen: Context.getOrUndefined(annotations, McpSchema.EnabledWhen)?.name || "always",
    }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
});

const readDirectory = () =>
  new Map(
    NodeFS.readdirSync(directory)
      .toSorted()
      .map((name) => [name, new Uint8Array(NodeFS.readFileSync(new URL(name, directory)))]),
  );
const isPinned = (name: string) => name === MANIFEST;

const pinnedEntries = (text: string) => {
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new Error(`${MANIFEST} must end with one newline`);
  const [header, ...tools] = lines.map((line) => {
    const value: unknown = JSON.parse(line);
    if (canonicalJson(value) !== line) throw new Error(`${MANIFEST}: not canonical: ${line}`);
    return value;
  });
  expect(header).toEqual({ schema: CATALOG_SCHEMA, tools: tools.length });
  return tools as ReadonlyArray<CatalogEntry>;
};

/** Top-level arguments of `export const layer = layerMcpTransport(Layer.mergeAll(...))`. */
const serverRegistrations = (source: string) => {
  const opening = "export const layer = layerMcpTransport(\n  Layer.mergeAll(";
  const start = source.indexOf(opening);
  if (start === -1) return [];
  const args: Array<string> = [];
  let depth = 0;
  let current = "";
  for (const char of source.slice(start + opening.length)) {
    if (char === "(") depth++;
    if (char === ")") {
      if (depth === 0) break;
      depth--;
    }
    if (char === "," && depth === 0) {
      args.push(current);
      current = "";
    } else current += char;
  }
  args.push(current);
  return args.map((arg) => arg.replaceAll(/\s+/g, "")).filter((arg) => arg !== "");
};

describe.skipIf(writing)("MCP tool catalog golden", () => {
  it("pins its manifest in SHA256SUMS", () => {
    expect(verifySums(readDirectory(), isPinned)).toEqual([]);
    expect([...readDirectory().keys()]).toEqual([PROVENANCE, SUMS_FILE, MANIFEST].toSorted());
  });

  it("refuses a changed or unlisted manifest", () => {
    const changed = readDirectory();
    changed.set(MANIFEST, flipLastByte(changed.get(MANIFEST)!));
    expect(verifySums(changed, isPinned)).toEqual([`${MANIFEST} does not match its pinned digest`]);
    const unlisted = readDirectory();
    unlisted.set(SUMS_FILE, new Uint8Array());
    expect(verifySums(unlisted, isPinned)).toEqual([`${MANIFEST} is not listed in ${SUMS_FILE}`]);
  });

  it("states its regeneration rule", () => {
    const provenance = NodeFS.readFileSync(new URL(PROVENANCE, directory), "utf8");
    expect(provenance).toContain(`${WRITE_ENV}=1`);
    expect(provenance).toContain("CI=true");
  });

  it("mirrors every registration of McpHttpServer.layer", () => {
    const source = NodeFS.readFileSync(
      new URL("../../../mcp/McpHttpServer.ts", import.meta.url),
      "utf8",
    );
    expect(serverRegistrations(source)).toEqual(SERVER_REGISTRATIONS);
    expect(source.replaceAll(/\s+/g, "")).toContain(
      "constlayerWorkstreamFleetPeerTools=toolkitRegistration(WorkstreamFleetPeerTools.toolkit,WorkstreamFleetPeerTools.handlers,);",
    );
  });

  it.effect("matches the registered tools and their input schemas exactly", () =>
    Effect.gen(function* () {
      const actual = yield* readCatalog;
      const names = actual.map(({ name }) => name);
      expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
      const pinned = pinnedEntries(NodeFS.readFileSync(new URL(MANIFEST, directory), "utf8"));
      const pinnedByName = new Map(pinned.map((entry) => [entry.name, entry]));
      const actualByName = new Map(actual.map((entry) => [entry.name, entry]));
      const drift = {
        dropped: pinned.filter(({ name }) => !actualByName.has(name)).map(({ name }) => name),
        added: actual.filter(({ name }) => !pinnedByName.has(name)).map(({ name }) => name),
        changed: actual
          .filter((entry) => {
            const previous = pinnedByName.get(entry.name);
            return previous !== undefined && canonicalJson(previous) !== canonicalJson(entry);
          })
          .map(({ name }) => name),
      };
      expect(
        drift,
        `The MCP tool catalog changed. Review it, then regenerate on a developer machine: ${WRITE_ENV}=1 vp test run apps/server/src/jones/mcp/toolCatalog/ToolCatalog.golden.test.ts`,
      ).toEqual({ dropped: [], added: [], changed: [] });
      expect(renderManifest(actual)).toBe(
        NodeFS.readFileSync(new URL(MANIFEST, directory), "utf8"),
      );
    }).pipe(Effect.provide(layerCatalog)),
  );
});

const outsideCaller = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("tool-catalog-environment"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "client:outside-session",
  thread: undefined,
  client: { sessionId: "outside-session", label: "Outside client", access: "full-access", linked },
});
const threadCaller: McpInvocationContext.McpInvocationScope = {
  ...outsideCaller(false),
  requestNamespace: "thread:thread-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "tool-catalog-contract", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "tool-catalog-contract", version: "1" },
  },
  getClient: Effect.die("Calls here never reach a client RPC handle."),
});
const isInvalidParams = Schema.is(McpSchema.InvalidParams);

/** One tools/call with no arguments, as `scope` would make it. */
const callAs = (
  server: McpServer.McpServer["Service"],
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
) =>
  server
    .callTool({ name, arguments: {} })
    .pipe(
      Effect.flip,
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    );

/**
 * A tool that acts as its calling thread is the boundary that keeps another environment's link,
 * or any other outside client, from acting as a thread here. `/mcp` hides it from calls as well as
 * from listing, so such a call fails closed before any handler, `delegate_task` included.
 */
describe.skipIf(writing)("thread-bound tools refuse outside callers", () => {
  it.effect(
    "answers an outside or linked caller's call as an unknown tool, before any handler",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const threadBound = server.tools
          .filter(
            ({ annotations }) =>
              Context.getOrUndefined(annotations, McpSchema.EnabledWhen) ===
              McpInvocationContext.hiddenFromOutsideClients,
          )
          .map(({ tool }) => tool.name);
        expect(threadBound).toContain("delegate_task");
        for (const linked of [false, true])
          for (const name of threadBound) {
            const error = yield* callAs(server, outsideCaller(linked), name);
            expect(isInvalidParams(error), `${name} (linked: ${linked})`).toBe(true);
            expect(error.message, `${name} (linked: ${linked})`).toBe(`Tool '${name}' not found`);
          }
      }).pipe(Effect.provide(layerCatalog)),
  );

  it.effect("dispatches the same delegate_task call from a thread, so the caller decides", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      // A thread passes the gate. Its call goes on into this harness's unimplemented services,
      // so the refusal above comes from who called, not from a missing tool.
      const error = yield* callAs(server, threadCaller, "delegate_task");
      expect(error.message).not.toBe("Tool 'delegate_task' not found");
    }).pipe(Effect.provide(layerCatalog)),
  );
});

/** Manual only, on a developer machine. It refuses under CI, so CI never rewrites the golden. */
describe.runIf(writing)("regenerate the MCP tool catalog golden", () => {
  it.effect("writes the manifest and SHA256SUMS", () =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
      if (inCi) return yield* Effect.die(`${WRITE_ENV} refuses to run when CI=${process.env.CI}`);
      const manifest = renderManifest(yield* readCatalog);
      NodeFS.writeFileSync(new URL(MANIFEST, directory), manifest);
      NodeFS.writeFileSync(
        new URL(SUMS_FILE, directory),
        renderSums(new Map([[MANIFEST, manifest]])),
      );
    }).pipe(Effect.provide(layerCatalog)),
  );
});
