/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { LaunchNotices } from "../../../../../mcp/LaunchNotices.ts";
import * as ProjectCloneTracker from "../../../../../project/ProjectCloneTracker.ts";
import * as PeerLinks from "../../../../../peer/PeerLinks.ts";
import * as PeerLinkRequests from "../../../../../peer/PeerLinkRequests.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ConversationPolicy from "../../../../conversationWorkspace/ConversationPolicy.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as CommandReceipts from "../../../../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../../../../orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "../../../../orchestration/SupersededTerminalTrace.ts";
import * as Orchestrator from "../../../../../orchestration-v2/Orchestrator.ts";
import { unusedCorePorts } from "../../../../testing/UnusedCorePorts.testkit.ts";
import * as ProjectionStore from "../../../../../orchestration-v2/ProjectionStore.ts";
import * as DeviceService from "../../../../../device/DeviceService.ts";
import * as ServerConfig from "../../../../../config.ts";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerEnvironment from "../../../../../environment/ServerEnvironment.ts";
import * as FeedbackStore from "../../../../../feedback/FeedbackStore.ts";
import * as GitManager from "../../../../../git/GitManager.ts";
import * as GitWorkflowService from "../../../../../git/GitWorkflowService.ts";
import * as IssueService from "../../../../../issue/IssueService.ts";
import * as MilestoneHub from "../../../../../milestones/MilestoneHub.ts";
import * as ProviderAdapterRegistry from "../../../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../../../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../../../project/ProjectService.ts";
import * as WorkspaceFolders from "../../../../../workspace/WorkspaceFolders.ts";
import * as PullRequestReviewGuideService from "../../../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../../../pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "../../../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as HomeWidgets from "../../../../../homeWidgets.ts";
import * as EnvironmentTheme from "../../../../../environmentTheme.ts";
import * as ProjectSetupScriptRunner from "../../../../../project/ProjectSetupScriptRunner.ts";
import { ProviderInstanceRegistry } from "../../../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../../../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../../../../../usage/UsageLimitSources.ts";
import * as DocumentText from "../../../../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../../../../peer/RemoteDelegation.ts";
import * as RemoteAdmissionIntake from "../../../../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as ReceiverInspection from "../../../../remoteAdmissionIntegration/Inspection.ts";
import * as ReceiverProtocol from "../../../../remoteAdmissionIntegration/protocolTools.ts";
import * as ServerSettings from "../../../../../serverSettings.ts";
import * as StorageCleanup from "../../../../../storageCleanup.ts";
import * as VcsStatusBroadcaster from "../../../../../vcs/VcsStatusBroadcaster.ts";
import * as ServerSecretStore from "../../../../../auth/ServerSecretStore.ts";
import * as AssetSigner from "../../../../../assets/AssetSigner.ts";
import * as ManagedProjectFolders from "../../../../../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../../../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadImportService from "../../../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadViewers from "../../../../../orchestration-v2/ThreadViewers.ts";
import * as HandoffTestkit from "../../../../mcp/handoffUnused.testkit.ts";
import * as HostResources from "../../../../../resourceTelemetry/HostResources.ts";
import * as ThreadIssueService from "../../../../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadSearch from "../../../../../orchestration-v2/ThreadSearch.ts";
import * as PreviewManager from "../../../../../preview/Manager.ts";
import * as McpSignIn from "../../../../../mcpApps/McpSignIn.ts";
import * as SourceControlRepositoryService from "../../../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../../../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../../../../../workspace/TaskFolders.ts";
import * as McpHttpServer from "../../../../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../../../../mcp/McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "../../../../../mcp/PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../../../../../preview/PreviewBrowser.ts";
import * as PeerForwarding from "../../../../../peer/PeerForwarding.ts";
import * as Workflows from "../../../../../workflows/Workflows.ts";
import * as Sqlite from "../../../../../persistence/Sqlite.ts";

import * as SidebarProfiles from "../../../../sidebarProfiles/service.ts";
import * as PersonalWorkstreams from "../../../../workstreams/personal/service.ts";
import * as AgentWorkstreams from "../../../../workstreams/personal/agentService.ts";

type TurnAttachment = Parameters<
  NonNullable<ConversationPolicy.ConversationPolicy["Service"]["registerTurnAttachment"]>
>[0];
const layerStubServices = (onAttachment: (attach: TurnAttachment) => void) =>
  Layer.mergeAll(
    Layer.succeed(Workflows.Workflows, Workflows.disabled),
    MilestoneHub.layer,
    Layer.mock(ReceiverInspection.ReceiverInspection)({}),
    Layer.mock(ReceiverProtocol.ReceiverPeerProtocol)({}),
    Layer.mock(ConversationPolicy.ConversationPolicy)({
      ownsPath: () => false,
      registerTurnAttachment: (attach) => Effect.sync(() => onAttachment(attach)),
    }),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
    Layer.mock(PeerLinks.PeerLinks)({}),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    McpProviderSessions.layer,
    Sqlite.layerMemory,
    Layer.mock(CommandReceipts.CommandReceiptStoreV2)({}),
    Layer.mock(EventSink.EventSinkV2)({ supersededTerminalTrace: SupersededTerminalTrace.make() }),
    Layer.mock(Orchestrator.OrchestratorV2)({ ...unusedCorePorts() }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
    Layer.mock(DeviceService.DeviceService)({}),
    Layer.mock(FeedbackStore.FeedbackStore)({}),
    Layer.mock(ThreadManagementService.ThreadManagementService)({}),
    Layer.mock(ThreadImportService.ThreadImportService)({}),
    ThreadViewers.layer,
    HandoffTestkit.layerUnused,
    Layer.mock(HostResources.HostResources)({}),
    Layer.mock(ProviderInstanceRegistry)({ getCatalogSource: () => undefined }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources)({}),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      isMcpCallerAttached: () => Effect.succeed(false),
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(LaunchNotices)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(RemoteAdmissionIntake.RemoteAdmissionIntake)({
      isLiveClaim: () => false,
      register: () => {},
    }),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
    Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
    // Listing tools never invokes the pull request or theme handlers.
    Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
    Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
    Layer.mock(HomeWidgets.HomeWidgetService)({}),
    Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
    ServerSettings.layerTest({}),
    Layer.mock(StorageCleanup.StorageCleanup)({}),
    Layer.mock(GitManager.GitManager)({}),
    Layer.mock(GitWorkflowService.GitWorkflowService)({}),
    Layer.mock(IssueService.IssueService)({}),
    Layer.mock(ThreadIssueService.ThreadIssueService)({}),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
    Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(TaskFolders.TaskFolders)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(PreviewManager.PreviewManager)({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({}),
    Layer.mock(AssetSigner.AssetSigner)({}),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(ThreadSearch.ThreadSearch)({}),
    Layer.mock(AgentWorkstreams.AgentWorkstreams)({}),
    Layer.mock(SidebarProfiles.SidebarProfiles)({}),
    Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({}),
    // Listing tools never starts an MCP sign-in.
    Layer.mock(McpSignIn.McpSignIn)({}),
  );

const ToolsListPayload = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          inputSchema: Schema.Struct({ type: Schema.optional(Schema.String) }),
          annotations: Schema.optional(
            Schema.Struct({
              readOnlyHint: Schema.optional(Schema.Boolean),
              destructiveHint: Schema.optional(Schema.Boolean),
              openWorldHint: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
  }),
);
const decodeToolsListPayload = Schema.decodeUnknownEffect(ToolsListPayload);

it.effect("production mcp layer lists worktree tools over http", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let registeredAttachment: TurnAttachment | undefined;
      let registrations = 0;
      const context = yield* HttpRouter.serve(McpHttpServer.layer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(McpSessionRegistry.layer),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed("environment-scratch" as never),
          }),
        ),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerStubServices((attach) => {
            registeredAttachment = attach;
            registrations++;
          }),
        ),
        Layer.build,
      );

      expect(registrations).toBe(1);
      expect(typeof registeredAttachment).toBe("function");
      const registry = Context.get(context, McpSessionRegistry.McpSessionRegistry).issue({
        threadId: ThreadId.make("thread-scratch"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      });
      const credential = yield* registry;
      expect(credential).toBeDefined();

      const httpClient = yield* HttpClient.HttpClient;
      const auth = credential!.config.authorizationHeader;
      const initResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: auth,
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"scratch","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initResponse.status).toBe(200);
      const sessionId = initResponse.headers["mcp-session-id"];

      const listResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: auth,
          "mcp-protocol-version": "2025-06-18",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
          "application/json",
        ),
      });
      const bodyText = yield* listResponse.text;
      const payload = yield* decodeToolsListPayload(bodyText.match(/\{.*\}/s)![0]);
      const tools = payload.result.tools;
      const toolNames = tools.map((tool) => tool.name);
      expect(toolNames).toContain("t3_worktree_handoff");
      expect(toolNames).toContain("t3_worktree_status");
      expect(toolNames).toContain("preview_status");
      expect(toolNames).toContain("delegate_task");
      expect(toolNames).toEqual(
        expect.arrayContaining([
          "t3_profiles_list",
          "t3_profile_create",
          "t3_profile_update",
          "t3_profile_members_set",
          "t3_workstreams_list",
          "t3_workstream_create",
          "t3_workstream_update",
          "t3_thread_workstream_set",
          "t3_thread_workstream_read",
        ]),
      );

      const retirement = tools.find((tool) => tool.name === "t3_worktree_retirement");
      expect(retirement?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });
      const handoff = tools.find((tool) => tool.name === "t3_worktree_handoff");
      expect(handoff?.annotations?.readOnlyHint).toBe(false);
      expect(handoff?.annotations?.destructiveHint).toBe(true);
      expect(handoff?.annotations?.openWorldHint).toBe(true);
      const status = tools.find((tool) => tool.name === "t3_worktree_status");
      expect(status?.annotations?.readOnlyHint).toBe(true);
      expect(status?.annotations?.destructiveHint).toBe(false);

      // MCP requires every tool input schema to be a top-level object schema.
      // A non-object schema (e.g. the anyOf produced by an empty
      // Schema.Struct({})) makes clients reject the entire server.
      for (const tool of tools) {
        expect(tool.inputSchema.type, `inputSchema.type of ${tool.name}`).toBe("object");
      }
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-mcp-" }).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      ),
    ),
  ),
);
