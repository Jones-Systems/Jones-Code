import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Adapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { DocumentText } from "../../provider/DocumentText.ts";
import * as Providers from "../../provider/testUtils/providerRegistryMock.ts";
import * as Dispatcher from "../dispatcher/DispatcherSlotService.ts";
import * as Provenance from "../ingressProvenance/IngressProvenanceService.ts";
import * as Delivery from "./ExternalRequestDelivery.ts";
import { make } from "./ExternalRequestService.ts";
import { ExternalMcpLineage } from "./lineageCommit.ts";
import { deliveryInput, owner, projectId, start, threadId } from "./testFixtures.ts";

const instanceId = ProviderInstanceId.make("codex");
const selection: ModelSelection = { instanceId, model: "gpt-test" };
const config = ServerConfig.layerTest(process.cwd(), {
  prefix: "jones-external-requests-test-",
}).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
const replay = Replay.layerWithRegistryAndServices(
  { name: "external-requests", runtimePolicyOverride: { cwd: "/fixture" } },
  Adapters.layerFromAdapters([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("Only durably accepted run intent is under test"),
    },
  ]),
  {
    databaseLayer: Sqlite.layerMemory,
    serverConfigLayer: config,
    runEffectWorker: false,
    runContinuationWorker: false,
    useProductionThreadManagement: true,
  },
);
const runtime = Layer.mergeAll(
  replay,
  config,
  Layer.mock(DocumentText)({}),
  ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(ManagedProjectFolders)({
    namedProjectsRoot: "/fixture",
    ensureScratchProject: Effect.succeed({ projectId }),
  }),
  Providers.layer([
    { instanceId, enabled: true, installed: true, models: [] } as unknown as ServerProvider,
  ]),
);
const services = Layer.mergeAll(Delivery.layer, Provenance.layer, Dispatcher.layer).pipe(
  Layer.provideMerge(runtime),
);

it.effect(
  "creates one Dispatcher run, restores its accepted receipt on recovery, and commits downstream taint before launch",
  () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const orchestrator = yield* OrchestratorV2;
      const projections = yield* ProjectionStoreV2;
      const dispatcher = yield* Dispatcher.DispatcherSlotService;
      const provenance = yield* Provenance.IngressProvenanceService;
      const sql = yield* SqlClient.SqlClient;
      const service = yield* make({ worker: false });
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("external-project"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: start,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Fixture",
          workspaceRoot: process.cwd(),
          defaultModelSelection: selection,
          scripts: [],
          createdAt: start,
          updatedAt: start,
        },
      });
      const makeThread = (id: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-${id}`),
          threadId: id,
          projectId,
          title: id,
          modelSelection: selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      yield* makeThread(threadId);
      yield* dispatcher.bind({ threadId, expectedRevision: 0, clientRequestId: "bind-fixture" });
      const link = yield* service.createLink(owner, {
        label: "Feedback",
        route: { kind: "dispatcher" },
        allowedOrigins: [],
      });
      yield* service.receive(deliveryInput(link));
      expect((yield* projections.getThreadShell(threadId))?.activeRunId).toBeNull();
      const [summary] = yield* service.list(owner, {});
      const pending = yield* service.get(owner, summary!.requestId);
      yield* service.decide(owner, { ...pending, decision: "approve" });
      yield* service.sweep;
      const shell = yield* projections.getThreadShell(threadId);
      const runId = shell?.activeRunId ?? shell?.latestRunId;
      expect(runId).toBeTruthy();
      const lineage = yield* provenance.lineageForRun(threadId, runId!);
      expect(lineage).toMatchObject({
        channel: "unattested",
        trustTier: "unattested",
        externalRequestId: pending.requestId,
      });
      const { commandId, messageId } = Delivery.externalDispatchIdentities(pending.requestId);
      const messages = yield* projections.getMessagesById(threadId, [messageId]);
      expect(messages.get(messageId)?.text).toContain("External Request · Feedback");

      // Simulate server loss after command acceptance, before writing the dispatch outcome.
      yield* sql`UPDATE jones_external_requests SET dispatch_state = 'pending' WHERE request_id = ${pending.requestId}`;
      const restarted = yield* make();
      yield* restarted.subscribe(owner, { statuses: ["approved"] }).pipe(
        Stream.filter((requests) =>
          requests.some((request) => request.dispatchState === "dispatched"),
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      expect((yield* restarted.get(owner, pending.requestId)).dispatchState).toBe("dispatched");
      expect((yield* projections.getThreadShell(threadId))?.latestRunId).toBe(runId);
      expect(
        yield* sql`SELECT command_id FROM jones_ingress_provenance WHERE command_id = ${commandId}`,
      ).toHaveLength(1);

      const child = ThreadId.make("test-next");
      yield* makeThread(child);
      const forwardedId = MessageId.make("external-forward");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("external-forward"),
          threadId: child,
          messageId: forwardedId,
          text: "Forwarded for triage",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(
          Effect.provideService(ExternalMcpLineage, {
            externalRequestId: pending.requestId,
            originLabel: lineage!.originLabel,
            rootIngressId: lineage!.rootIngressId,
            parentRunId: runId!,
            viaTool: "t3_thread_send",
          }),
        );
      const forwarded = (yield* projections.getMessagesById(child, [forwardedId])).get(forwardedId);
      expect(forwarded?.runId).toBeTruthy();
      expect(
        (yield* provenance.lineageForRun(child, RunId.make(forwarded!.runId!)))?.externalRequestId,
      ).toBe(pending.requestId);
    }).pipe(Effect.provide(services)),
);
