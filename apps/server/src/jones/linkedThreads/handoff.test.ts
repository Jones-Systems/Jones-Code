/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SqlClient from "effect/sql/SqlClient";
import { EnvironmentId, ThreadId, RunId, CommandId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  ThreadHandoffToolResult,
  ThreadLinkToolResult,
  type LinkedThreadLink,
  type ThreadHandoffToolInput,
} from "@t3tools/contracts/jones/linkedThreads";
import { REMOTE_ADMISSION_OBSERVATION_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Toolkit from "effect/ai/Toolkit";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import { type ThreadStartGate, toLayer } from "../../mcp/McpToolAccess.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  type DispatchModeLimitValue,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../mcp/OrchestratorMcpService.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as Dispatch from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProviderAdapters from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as Secrets from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitDriver from "../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Forwarding from "../../peer/PeerForwarding.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Links from "./LinkedThreads.ts";
import * as Launch from "./launchTransport.ts";
import * as Handoff from "./handoff.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import migration from "../persistence/Migrations/122_JonesThreadLinks.ts";
import mirrorRevision from "../persistence/Migrations/179_JonesThreadLinkMirrorRevision.ts";
import handoffOffers from "../persistence/Migrations/206_JonesThreadHandoffOffers.ts";
import remoteSendReceiptsMigration from "../persistence/Migrations/163_JonesRemoteSendReceipts.ts";
import { acceptingSendReceipts } from "../remoteDelegation/RemoteDelegation.testkit.ts";
import { RecordedAppThreadJson } from "../../orchestration-v2/RecordedTypes.ts";
import {
  encodeLinkedMessageOrigin,
  withLinkedMessageOrigin,
} from "../peerTransport/LinkedMessageOrigin.ts";
import { handoffRequestKey, linkedThreadIdentity } from "./identity.ts";
import type { HandoffOffer } from "./repository.ts";
import * as OriginDelivery from "../remoteAdmissionOrigin/OriginDelivery.ts";
import * as OriginBindings from "../remoteAdmissionOrigin/OriginPeerBindings.ts";
import { legacyCapabilities } from "../remoteAdmissionOrigin/capabilities.testkit.ts";
import {
  encodeIntent,
  encodeReturnBinding,
  type ObservationRow,
} from "../remoteAdmissionOrigin/OriginStore.ts";
import {
  ThreadHandoffTool,
  threadHandoffHandler,
  ThreadLinkTool,
  threadLinkHandler,
} from "./tools.ts";
import { layerMcpServerConfig } from "../mcp/mcpServerConfig.testkit.ts";

const here = EnvironmentId.make("here"),
  origin = ThreadId.make("origin"),
  target = ThreadId.make("target");
const decodeLinkFailure = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestratorMcpFailure));
const decodeLinkResult = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadLinkToolResult));
const decodeFailure = Schema.decodeUnknownSync(OrchestratorMcpFailure);
const encodeFailure = Schema.encodeSync(OrchestratorMcpFailure);
const input: ThreadHandoffToolInput = {
  to: { type: "existing", threadId: target },
  goal: "Finish feature",
  scope: "One lane",
  status: "Ready",
  clientRequestId: "stable-key",
};
const scope: Invocation.McpInvocationScope = {
  environmentId: here,
  issuedAt: 0,
  requestNamespace: "handoff-test",
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: origin,
    providerInstanceId: liveThreadShell(origin).providerInstanceId,
    providerSessionId: "session",
  },
  client: undefined,
};
const gate: ThreadStartGate = {
  start: Effect.succeed({
    runtimeMode: "full-access",
    interactionMode: "default",
    linkOrigin: undefined,
  }),
  continueWithin: (_target, effect) => effect,
};
function fixture(
  sendError?: OrchestratorMcpFailure,
  options: {
    runtimeMode?: RuntimeMode;
    originTitle?: () => string;
    send?: Orchestrator.OrchestratorMcpService["Service"]["sendToThread"];
    forwarding?: Forwarding.PeerForwarding["Service"]["call"];
    links?: Links.LinkedThreads["Service"];
  } = {},
) {
  const messages: string[] = [],
    launchKeys: string[] = [],
    launchTexts: string[] = [],
    linkIds = new Set<string>(),
    offers = new Map<string, HandoffOffer>();
  const services = Layer.mergeAll(
    Layer.succeed(Invocation.McpInvocationContext, scope),
    Layer.mock(Environment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(here),
      getDescriptor: Effect.succeed({
        environmentId: here,
        label: "Laptop",
      } as ExecutionEnvironmentDescriptor),
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.sync(() => {
          const shell = liveThreadShell(id, { runtimeMode: options.runtimeMode ?? "full-access" });
          return id === origin && options.originTitle !== undefined
            ? { ...shell, title: options.originTitle() }
            : shell;
        }),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      disabled: undefined,
      enabled: Effect.succeed(true),
      get: () => Effect.succeedNone,
    }),
    Layer.mock(Forwarding.PeerForwarding)(
      options.forwarding === undefined ? {} : { call: options.forwarding },
    ),
    Layer.mock(Orchestrator.OrchestratorMcpService)({
      sendToThread: (_scope, value) => {
        messages.push(value.clientRequestId ?? "");
        if (options.send !== undefined) return options.send(_scope, value);
        return sendError === undefined
          ? Effect.succeed({
              threadId: target,
              messageId: "message" as never,
              runId: RunId.make("run"),
              status: "queued",
              delivery: "queued",
            })
          : Effect.fail(sendError);
      },
    }),
    Layer.mock(Launch.HandoffLaunch)({
      launch: (value) => {
        launchKeys.push(value.clientRequestId ?? "");
        launchTexts.push(value.message ?? "");
        return Effect.succeed({
          threadId: target,
          projectId: liveThreadShell(target).projectId,
          modelSelection: liveThreadShell(target).modelSelection,
          runId: RunId.make("run"),
          status: "queued",
          initialMessage: "accepted",
          replayed: launchKeys.length > 1,
        });
      },
    }),
    options.links === undefined
      ? Layer.mock(Links.LinkedThreads)({
          offer: (value) =>
            Effect.sync(() => {
              const key = [value.owner, value.environmentId, value.requestKey].join("\n");
              const first = offers.get(key) ?? value;
              offers.set(key, first);
              return first.input === value.input ? first : null;
            }),
          link: (_actor, value) => {
            const identity = linkedThreadIdentity(value.kind, value.from, value.to);
            linkIds.add(identity.linkId);
            const link: LinkedThreadLink = {
              ...identity,
              kind: value.kind,
              basis: value.basis,
              assertedBy: "agent",
              reverse: "local",
              acceptance: "offered",
              handoff: value.handoff ?? null,
              remote: null,
              createdAt: "now",
              updatedAt: "now",
              acceptedAt: null,
            };
            return Effect.succeed({ link, outcome: "recorded", revision: 1 });
          },
          recordMirrorStatus: ({ mutation, reverse }) =>
            Effect.succeed({ ...mutation.link, reverse }),
        })
      : Layer.succeed(Links.LinkedThreads, options.links),
  );
  return {
    messages,
    launchKeys,
    launchTexts,
    linkIds,
    layer: Handoff.layer.pipe(Layer.provideMerge(services)),
  };
}

const encodeEffectFromJsonStringRecordedAppThreadJson = Schema.encodeEffect(
  Schema.fromJsonString(RecordedAppThreadJson),
);

it.effect.each(["retry", "link first", "unlink first", "handoff first"] as const)(
  "mirrored continuations preserve the newest explicit action with %s",
  (scenario) => {
    const away = EnvironmentId.make("away");
    const from = { environmentId: here, threadId: origin };
    const to = { environmentId: away, threadId: target };
    const threads = Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
    });
    const linkedLayer = (environmentId: EnvironmentId) =>
      Links.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            threads,
            Layer.succeed(Environment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.die("unused"),
            }),
            Layer.effectDiscard(
              Effect.gen(function* () {
                yield* migration;
                yield* mirrorRevision;
                yield* handoffOffers;
                const sql = yield* SqlClient.SqlClient;
                yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL, updated_at TEXT)`;
                const encodeThread = encodeEffectFromJsonStringRecordedAppThreadJson;
                for (const id of [origin, target]) {
                  const payload = yield* encodeThread(
                    idleThreadProjection(liveThreadShell(id)).thread,
                  );
                  yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${id}, NULL, ${payload}, NULL)`;
                }
              }),
            ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
          ),
        ),
      );
    return Effect.gen(function* () {
      const source = Context.get(yield* Layer.build(linkedLayer(here)), Links.LinkedThreads);
      const receiver = Context.get(yield* Layer.build(linkedLayer(away)), Links.LinkedThreads);
      let remoteScope: Invocation.McpInvocationScope = {
        ...scope,
        environmentId: away,
        thread: undefined,
        client: {
          sessionId: "peer",
          label: "Laptop",
          access: "full-access",
          linked: true,
        },
      };
      const toolkit = Toolkit.make(ThreadLinkTool);
      const toolContext = (
        links: Links.LinkedThreads["Service"],
        forwarding?: Forwarding.PeerForwarding["Service"],
      ) =>
        Layer.build(
          McpHttpServer.toolkitRegistration(
            toolkit,
            toLayer(toolkit, { t3_thread_link: threadLinkHandler }),
          ).pipe(
            Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
            Layer.provide(
              Layer.mergeAll(
                threads,
                Layer.succeed(Links.LinkedThreads, links),
                Layer.mock(Orchestrator.OrchestratorMcpService)({}),
                forwarding === undefined
                  ? Layer.mock(Forwarding.PeerForwarding)({})
                  : Layer.succeed(Forwarding.PeerForwarding, forwarding),
              ),
            ),
          ),
        );
      const receiverContext = yield* toolContext(receiver);
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "handoff-mirror", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "handoff-mirror", version: "1" },
        },
        getClient: Effect.die("unused"),
      });
      const callLink = (
        context: typeof receiverContext,
        invocation: Invocation.McpInvocationScope,
        links: Links.LinkedThreads["Service"],
        args: unknown,
      ) =>
        Context.get(context, McpServer.McpServer)
          .callTool({ name: "t3_thread_link", arguments: args as Record<string, unknown> })
          .pipe(
            Effect.provideService(Invocation.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provide(context),
            // An actual peer request owns receiver services, never the forwarding caller's store.
            Effect.provideService(Links.LinkedThreads, links),
            Effect.flatMap((response) => {
              const text = response.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("");
              return response.isError
                ? decodeLinkFailure(text).pipe(Effect.flatMap(Effect.fail))
                : decodeLinkResult(text);
            }),
          );
      const invoke = (args: unknown) => callLink(receiverContext, remoteScope, receiver, args);
      const payloads: Record<string, unknown>[] = [];
      const peerCommitted = yield* Deferred.make<void>();
      const releaseReply = yield* Deferred.make<void>();
      let holdReply = false;
      const forwarding = Context.get(
        yield* Layer.build(
          Forwarding.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
                threads,
                Layer.mock(Projects.ProjectService)({
                  getById: () => Effect.succeedNone,
                }),
                Layer.mock(PeerLinks.PeerLinks)({
                  disabled: undefined,
                  enabled: Effect.succeed(true),
                  get: () => Effect.succeedNone,
                }),
                Layer.mock(Peers.PeerMcpClient)({
                  call: (request) => {
                    payloads.push(request.arguments);
                    expect(request.origin?.thread?.threadId).toBe(origin);
                    remoteScope = withLinkedMessageOrigin(
                      remoteScope,
                      encodeLinkedMessageOrigin(request.origin!),
                    )!;
                    const held = holdReply;
                    holdReply = false;
                    return invoke(request.arguments).pipe(
                      Effect.tap(() =>
                        held
                          ? Deferred.succeed(peerCommitted, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseReply)),
                            )
                          : Effect.void,
                      ),
                    ) as never;
                  },
                }),
              ),
            ),
          ),
        ),
        Forwarding.PeerForwarding,
      );
      let sends = 0;
      const f = fixture(undefined, {
        links: source,
        forwarding: (caller, tool, environmentId, request) =>
          tool.name === "t3_thread_link"
            ? forwarding.call(caller, tool, environmentId, request)
            : Effect.sync(() => {
                sends++;
                return { delivery: "queued" } as never;
              }),
      });
      const handoff = (yield* Layer.build(f.layer)).pipe(Context.get(Handoff.ThreadHandoff));
      const request = {
        ...input,
        to: { type: "existing" as const, environmentId: away, threadId: target },
      };
      if (scenario !== "retry") {
        const sourceContext = yield* toolContext(source, forwarding);
        const local = (args: unknown) => callLink(sourceContext, scope, source, args);
        const link = { action: "link", kind: "continuation", from, to };
        const unlink = {
          action: "unlink",
          linkId: linkedThreadIdentity("continuation", from, to).linkId,
        };
        const relink = scenario === "unlink first";
        if (relink) yield* local(link);
        holdReply = true;
        const delayed = (
          scenario === "handoff first"
            ? handoff.execute(request, gate).pipe(Effect.provide(f.layer))
            : local(relink ? unlink : link)
        ).pipe(Effect.forkScoped);
        const firstReply = yield* delayed;
        yield* Deferred.await(peerCommitted);
        const latest = yield* local(relink ? link : unlink);
        expect(latest.mirror.state).toBe("recorded");
        yield* Deferred.succeed(releaseReply, undefined);
        const delivered = yield* Fiber.join(firstReply);
        const user = { type: "user" as const };
        const onSource = (yield* source.list(user, { thread: from })).links;
        const onReceiver = (yield* receiver.list(user, { thread: to })).links;
        expect(onSource.map((copy) => [copy.linkId, copy.reverse])).toEqual(
          relink ? [[unlink.linkId, "recorded"]] : [],
        );
        expect(onReceiver.map((copy) => [copy.linkId, copy.reverse])).toEqual(
          relink ? [[unlink.linkId, "recorded"]] : [],
        );
        if (scenario === "handoff first") {
          expect(delivered).toMatchObject({
            delivery: "queued",
            link: null,
            mirror: { state: "recorded" },
          });
          expect(sends).toBe(1);
          expect(
            (yield* source
              .link(user, { kind: "continuation", from, to, basis: "handoff" })
              .pipe(Effect.flip)).reason,
          ).toBe("not_found");
        }
        return;
      }
      const first = yield* handoff.execute(request, gate).pipe(Effect.provide(f.layer));
      expect(first.mirror.state).toBe("recorded");
      expect((yield* receiver.list({ type: "user" }, { thread: to })).links).toHaveLength(1);
      yield* receiver.unlink({ type: "user" }, { linkId: first.link!.linkId });
      expect((yield* source.list({ type: "user" }, { thread: from })).links).toHaveLength(1);
      const retry = yield* handoff.execute(request, gate).pipe(Effect.provide(f.layer));
      expect((yield* receiver.list({ type: "user" }, { thread: to })).links).toEqual([]);
      expect(payloads[1]).toMatchObject({ action: "link", basis: "handoff", from, to });
      expect(retry.mirror.state).toBe("unavailable");
      const manual = yield* invoke({ action: "link", kind: "continuation", from, to });
      expect(manual.outcome).toBe("recorded");
      expect((yield* receiver.list({ type: "user" }, { thread: to })).links).toHaveLength(1);
      yield* receiver.unlink({ type: "user" }, { linkId: manual.link!.linkId });
      const authenticated = remoteScope.client!;
      for (const client of [
        { ...authenticated, remoteOrigin: undefined },
        {
          ...authenticated,
          remoteOrigin: { ...authenticated.remoteOrigin!, linkSessionId: "forged" },
        },
        {
          ...authenticated,
          remoteOrigin: { ...authenticated.remoteOrigin!, thread: { threadId: "other" } },
        },
        { ...authenticated, linked: false },
      ]) {
        remoteScope = { ...remoteScope, client };
        expect(
          yield* invoke({ action: "link", kind: "continuation", basis: "handoff", from, to }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "capability_denied" });
      }
      expect((yield* receiver.list({ type: "user" }, { thread: to })).links).toEqual([]);
    }).pipe(Effect.scoped);
  },
);
it.effect("portable handoff renders attribution without delivery or a link", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const handoffs = yield* Handoff.ThreadHandoff;
    const result = yield* handoffs.execute({ ...input, to: { type: "portable" } }, gate);
    expect(result.delivery).toBe("not_sent");
    expect(result.link).toBeNull();
    expect(result.destination).toBeNull();
    expect(result.handoffText).toContain("thread `origin` on Laptop");
    expect(result.handoffText).toContain("check `t3_environment_links`");
    expect(f.messages).toEqual([]);
    expect(f.launchKeys).toEqual([]);
    expect(f.linkIds.size).toBe(0);
  }).pipe(Effect.provide(f.layer));
});
it.effect("existing and new handoffs retain keys and offered ownership across retries", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const handoffs = yield* Handoff.ThreadHandoff;
    const existing = yield* handoffs.execute(input, gate);
    expect(existing.delivery).toBe("queued");
    expect(existing.link?.acceptance).toBe("offered");
    const request = { ...input, to: { type: "new" as const, title: "Continue" } };
    const first = yield* handoffs.execute(request, gate);
    const retry = yield* handoffs.execute(request, gate);
    expect(first.destination).toEqual(retry.destination);
    expect(retry.launch?.replayed).toBe(true);
    expect(f.messages).toEqual(["handoff:stable-key:message"]);
    expect(f.launchKeys).toEqual(["handoff:stable-key", "handoff:stable-key"]);
    expect(f.launchTexts[0]).toBe(f.launchTexts[1]);
    expect(f.linkIds.size).toBe(1);
    expect(first.link?.acceptance).toBe("offered");
  }).pipe(Effect.provide(f.layer));
});
it.effect(
  "rejected existing delivery records no continuation; ambiguous delivery remains offered",
  () => {
    const rejected = fixture(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The receiver blocks messages.",
      }),
    );
    const unknown = fixture(
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Transport outcome is unknown: route not found.",
      }),
    );
    const check = (f: ReturnType<typeof fixture>, delivery: "rejected" | "unknown") =>
      Effect.gen(function* () {
        const result = yield* (yield* Handoff.ThreadHandoff).execute(input, gate);
        expect(result.delivery).toBe(delivery);
        expect(f.linkIds.size).toBe(delivery === "rejected" ? 0 : 1);
        expect(result.link?.acceptance ?? null).toBe(delivery === "rejected" ? null : "offered");
      }).pipe(Effect.provide(f.layer));
    return check(rejected, "rejected").pipe(Effect.andThen(check(unknown, "unknown")));
  },
);

it.effect("a handoff retried after a rename and another handoff is still the accepted one", () => {
  let title = "Original title";
  const accepted = new Map<string, string>();
  let loseReply = true;
  const f = fixture(undefined, {
    originTitle: () => title,
    // The receiver keeps the first message a key named, and the first reply is lost.
    send: (_scope, { message, clientRequestId }) => {
      const first = accepted.get(clientRequestId!) ?? message;
      accepted.set(clientRequestId!, first);
      const lost = loseReply;
      loseReply = false;
      return lost
        ? Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: "Reply lost." }),
          )
        : first === message
          ? Effect.succeed({
              threadId: target,
              messageId: "message" as never,
              runId: RunId.make("run"),
              status: "running",
              delivery: "started",
            })
          : Effect.fail(
              new OrchestratorMcpFailure({ code: "request_conflict", message: "Other message." }),
            );
    },
  });
  // Each call builds the service again, as after a crash.
  const execute = (request: ThreadHandoffToolInput) =>
    Handoff.ThreadHandoff.pipe(
      Effect.flatMap((handoffs) => handoffs.execute(request, gate)),
      Effect.provide(f.layer),
    );
  return Effect.gen(function* () {
    const lost = yield* execute(input);
    expect(lost.delivery).toBe("unknown");

    title = "Renamed since";
    const other = { ...input, goal: "Another goal", clientRequestId: "another-key" };
    expect((yield* execute(other)).delivery).toBe("accepted");
    const retried = yield* execute(input);
    expect(retried.delivery).toBe("accepted");
    expect(retried.handoff).toEqual(lost.handoff);
    expect(f.messages).toHaveLength(3);

    // The same key cannot hand off something else, and nothing is sent to find that out.
    const edited = yield* execute({ ...input, goal: "Edited goal" });
    expect(edited).toMatchObject({ delivery: "rejected", link: null });
    expect(edited.detail).toContain("Use a new key");
    expect(f.messages).toHaveLength(3);
  });
});

it.effect.each(["held", "denied", "cancelled"] as const)(
  "preserves a linked existing-target handoff admission in state %s",
  (status) => {
    const away = EnvironmentId.make("away");
    const remoteAdmission = { id: "admission", bindingDigest: "b".repeat(64), status };
    const f = fixture(undefined, {
      forwarding: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: status === "held" ? "remote_admission_pending" : "remote_admission_denied",
            message: "Receiver decision.",
            remoteAdmission,
          }),
        ),
    });
    return Effect.gen(function* () {
      const result = yield* (yield* Handoff.ThreadHandoff).execute(
        {
          ...input,
          to: { type: "existing", environmentId: away, threadId: target },
        },
        gate,
      );
      expect(result).toMatchObject({
        delivery: status === "held" ? "not_sent" : "rejected",
        remoteAdmission,
        link: null,
      });
      expect(f.linkIds.size).toBe(0);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each(["denied", "approved"] as const)(
  "a same-key retry during evaluation waits for the existing-target handoff to be %s",
  (decision) =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const decide = yield* Deferred.make<void>();
      const remoteAdmission = {
        id: "admission",
        bindingDigest: "b".repeat(64),
        status: "evaluating" as const,
      };
      const sendKeys: unknown[] = [];
      let mirrors = 0;
      const f = fixture(undefined, {
        forwarding: (_scope, tool, _environmentId, args) =>
          Effect.gen(function* () {
            if (tool.name === "t3_thread_link") {
              mirrors++;
              return { outcome: "recorded" } as never;
            }
            expect(tool.name).toBe("t3_thread_send");
            sendKeys.push((args as { clientRequestId: string }).clientRequestId);
            if (sendKeys.length === 2)
              return yield* new OrchestratorMcpFailure({
                code: "remote_admission_pending",
                message: "Evaluation in progress.",
                remoteAdmission,
              });
            yield* Deferred.succeed(evaluating, undefined);
            yield* Deferred.await(decide);
            if (decision === "denied")
              return yield* new OrchestratorMcpFailure({
                code: "remote_admission_denied",
                message: "Receiver declined.",
                remoteAdmission: { ...remoteAdmission, status: "denied" },
              });
            return { delivery: "queued" } as never;
          }),
      });
      yield* Effect.gen(function* () {
        const handoffs = yield* Handoff.ThreadHandoff;
        const request = {
          ...input,
          to: {
            type: "existing" as const,
            environmentId: EnvironmentId.make("away"),
            threadId: target,
          },
        };
        const original = yield* handoffs.execute(request, gate).pipe(Effect.forkChild);
        yield* Deferred.await(evaluating);
        expect(yield* handoffs.execute(request, gate)).toMatchObject({
          delivery: "not_sent",
          link: null,
          remoteAdmission,
        });
        expect(sendKeys).toEqual(["handoff:stable-key:message", "handoff:stable-key:message"]);
        expect(f.linkIds.size).toBe(0);
        expect(mirrors).toBe(0);
        yield* Deferred.succeed(decide, undefined);
        const finished = yield* Fiber.join(original);
        expect(finished.delivery).toBe(decision === "approved" ? "queued" : "rejected");
        expect(finished.link?.acceptance ?? null).toBe(decision === "approved" ? "offered" : null);
        expect(f.linkIds.size).toBe(decision === "approved" ? 1 : 0);
        expect(mirrors).toBe(decision === "approved" ? 1 : 0);
      }).pipe(Effect.provide(f.layer));
    }),
);

it.effect.each(["denied", "cancelled"] as const)(
  "records no continuation when a renamed origin retries an existing-target handoff after %s",
  (status) => {
    const away = EnvironmentId.make("away");
    const request = {
      ...input,
      to: { type: "existing" as const, environmentId: away, threadId: target },
    };
    const conflict = "The same request key was used with different content.";
    const remoteAdmission = { id: "admission", bindingDigest: "b".repeat(64), status };
    const decodeSend = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
    const sends: OrchestratorMcpThreadSendInput[] = [];
    let title = "Original origin";
    const f = fixture(undefined, {
      originTitle: () => title,
      forwarding: (_scope, tool, _environmentId, args) => {
        if (tool.name !== "t3_thread_send")
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "capability_denied", message: "No mirror." }),
          );
        const send = decodeSend(args);
        const original = sends[0];
        sends.push(send);
        return Effect.fail(
          new OrchestratorMcpFailure(
            original !== undefined &&
              send.clientRequestId === original.clientRequestId &&
              send.message !== original.message
              ? { code: "request_conflict", message: conflict }
              : {
                  code: "remote_admission_denied",
                  message: "Receiver closed the request.",
                  remoteAdmission,
                },
          ),
        );
      },
    });
    return Effect.gen(function* () {
      const handoffs = yield* Handoff.ThreadHandoff;
      expect(yield* handoffs.execute(request, gate)).toMatchObject({
        delivery: "rejected",
        remoteAdmission,
        link: null,
      });
      title = "Renamed origin";
      const retry = yield* handoffs.execute(request, gate);
      expect(sends).toHaveLength(2);
      expect(sends[1]?.clientRequestId).toBe(sends[0]?.clientRequestId);
      expect(sends[0]?.message).toContain("Original origin");
      expect(sends[1]?.message).toBe(sends[0]?.message);
      expect(f.linkIds.size).toBe(0);
      expect(retry).toMatchObject({ delivery: "rejected", remoteAdmission, link: null });
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("preserves production blocked-send refusal locally and through forwarding", () => {
  const away = EnvironmentId.make("away");
  const blocked = new Dispatch.OrchestratorThreadMessagesBlockedError({
    commandId: CommandId.make("blocked"),
    threadId: target,
  });
  const ambiguous = new Dispatch.OrchestratorDispatchError({
    commandId: CommandId.make("unknown"),
    commandType: "message.dispatch",
    cause: new Error("Connection closed"),
  });
  const decodeSend = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
  const check = (error: typeof blocked | typeof ambiguous, remote: boolean) => {
    let sendAttempts = 0;
    const threads = Layer.unwrap(
      Effect.map(SqlClient.SqlClient, (sql) =>
        Layer.mock(Threads.ThreadManagementService)({
          remoteSendReceipts: acceptingSendReceipts(sql).remoteSendReceipts,
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id))),
          getProjectThreadRecords: ({ threadId }) =>
            Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
          sendToThread: () => {
            sendAttempts++;
            return Effect.fail(error);
          },
        }),
      ),
    ).pipe(
      Layer.provide(
        Layer.effectDiscard(remoteSendReceiptsMigration).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    );
    const mcp = Orchestrator.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerMcpServerConfig,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          threads,
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
          Layer.mock(Projects.ProjectService)({}),
          Layer.mock(Secrets.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(GitDriver.GitVcsDriver)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorMcpService;
      const forwarding = yield* Forwarding.PeerForwarding;
      const f = fixture(undefined, {
        send: service.sendToThread,
        forwarding: forwarding.call,
      });
      const result = yield* Effect.flatMap(Handoff.ThreadHandoff, (handoff) =>
        handoff.execute(
          { ...input, to: { ...input.to, ...(remote ? { environmentId: away } : {}) } },
          gate,
        ),
      ).pipe(Effect.provide(f.layer));
      expect(sendAttempts).toBe(1);
      expect(result.delivery).toBe(error === blocked ? "rejected" : "unknown");
      expect(f.linkIds.size).toBe(error === blocked ? 0 : 1);
      expect(result.link?.acceptance ?? null).toBe(error === blocked ? null : "offered");
    }).pipe(
      Effect.provide(
        Forwarding.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
              threads,
              Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
              SqlitePersistence.layerMemory,
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                currentGeneration: () => Effect.succeedSome("original-link"),
                enabled: Effect.succeed(true),
                get: () => Effect.succeedNone,
              }),
              Layer.mock(Peers.PeerMcpClient)({
                call: (request) =>
                  request.tool === "t3_thread_read"
                    ? Effect.succeed({
                        remoteMessagePolicy: {
                          schemaVersion: "t3.linked-message-policy/v1",
                          authenticatedOrigin: true,
                          incomingAcceptance: true,
                        },
                      } as never)
                    : request.tool === "t3_thread_send"
                      ? (Effect.gen(function* () {
                          const service = yield* Orchestrator.OrchestratorMcpService;
                          const receiver = withLinkedMessageOrigin(
                            {
                              ...scope,
                              environmentId: away,
                              thread: undefined,
                              client: {
                                sessionId: "peer",
                                label: "Peer",
                                access: "full-access",
                                linked: true,
                              },
                            },
                            encodeLinkedMessageOrigin(request.origin!),
                          )!;
                          return yield* service
                            .sendToThread(receiver, decodeSend(request.arguments))
                            .pipe(
                              Effect.mapError((failure) => decodeFailure(encodeFailure(failure))),
                            );
                        }).pipe(Effect.provide(mcp)) as never)
                      : Effect.fail(
                          new OrchestratorMcpFailure({
                            code: "orchestration_error",
                            message: "Connection closed",
                          }),
                        ),
              }),
            ),
          ),
          Layer.provideMerge(mcp),
        ),
      ),
    );
  };
  return check(blocked, false).pipe(
    Effect.andThen(check(blocked, true)),
    Effect.andThen(check(ambiguous, false)),
    Effect.andThen(check(ambiguous, true)),
  );
});

const decodeEffectFromJsonStringThreadHandoffToolResult = Schema.decodeEffect(
  Schema.fromJsonString(ThreadHandoffToolResult),
);

it.effect.each([
  { receiverRaises: false, name: "admits an unchanged receiver" },
  { receiverRaises: true, name: "refuses a receiver mode raise after precheck" },
])("installs the real handoff dispatch limit and $name", ({ receiverRaises }) => {
  let observedLimit: DispatchModeLimitValue | undefined;
  let admitted = 0;
  const f = fixture(undefined, {
    runtimeMode: "approval-required",
    send: (_scope, request) =>
      Effect.gen(function* () {
        observedLimit = yield* DispatchModeLimit;
        const lockedReceiver = liveThreadShell(request.threadId, {
          runtimeMode: receiverRaises ? "full-access" : "approval-required",
        });
        const exceeded =
          observedLimit === undefined
            ? undefined
            : exceededDispatchModeLimit(observedLimit, lockedReceiver);
        if (exceeded !== undefined) {
          if (observedLimit?.refused !== undefined)
            yield* Ref.set(observedLimit.refused, {
              threadId: request.threadId,
              mode: exceeded,
              runtimeMode: lockedReceiver.runtimeMode,
              interactionMode: lockedReceiver.interactionMode,
            });
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Locked dispatch refused the raised receiver.",
          });
        }
        admitted++;
        return {
          threadId: target,
          messageId: "message" as never,
          runId: RunId.make("run"),
          status: "queued" as const,
          delivery: "queued" as const,
        };
      }),
  });
  const toolkit = Toolkit.make(ThreadHandoffTool);
  const handlers = toLayer(toolkit, { t3_thread_handoff: threadHandoffHandler });
  const client = McpSchema.McpServerClient.of({
    clientId: 1,
    protocolVersion: "2025-06-18",
    clientCapabilities: {},
    clientInfo: { name: "handoff-race", version: "1" },
    initializePayload: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "handoff-race", version: "1" },
    },
    getClient: Effect.die("unused"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const response = yield* server.callTool({ name: "t3_thread_handoff", arguments: input });
    const result = yield* decodeEffectFromJsonStringThreadHandoffToolResult(
      response.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    );
    expect(observedLimit).toMatchObject({
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    expect(observedLimit?.refused).toBeDefined();
    if (observedLimit?.refused !== undefined) {
      expect(yield* Ref.get(observedLimit.refused)).toEqual(
        receiverRaises
          ? {
              threadId: target,
              mode: "runtime",
              runtimeMode: "full-access",
              interactionMode: "default",
            }
          : undefined,
      );
    }
    expect(admitted).toBe(receiverRaises ? 0 : 1);
    expect(result.delivery).toBe(receiverRaises ? "unknown" : "queued");
    if (receiverRaises)
      expect(result.detail).toBe("The receiver did not confirm message acceptance.");
  }).pipe(
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      McpHttpServer.toolkitRegistration(toolkit, handlers).pipe(
        Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
        Layer.provideMerge(f.layer),
      ),
    ),
  );
});

it("bounds prefixed keys without losing deterministic retries", () => {
  const key = "x".repeat(256);
  expect(handoffRequestKey(key, true).length).toBeLessThanOrEqual(256);
  expect(handoffRequestKey(key, true)).toBe(handoffRequestKey(key, true));
  expect(handoffRequestKey(key, true)).not.toBe(handoffRequestKey(key + "y", true));
  expect(handoffRequestKey("key", true)).toBe("handoff:key:message");
});

it.effect("does not advise a retry for a linked launch conflict", () => {
  const away = EnvironmentId.make("away");
  const conflict = "A linked launch with this key is in progress and was not sent again.";
  const forwarded: string[] = [];
  const f = fixture(undefined, {
    forwarding: (_scope, tool) => {
      forwarded.push(tool.name);
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "request_conflict",
          message: conflict,
        }),
      ) as never;
    },
  });
  return Effect.gen(function* () {
    const handoffs = yield* Handoff.ThreadHandoff;
    const result = yield* handoffs.execute(
      { ...input, to: { type: "new", environmentId: away, title: "Continue" } },
      gate,
    );
    expect(forwarded).toEqual(["t3_thread_launch"]);
    expect(result.destination).toBeNull();
    expect(result.detail).not.toMatch(/retry only/i);
    expect(result.detail).toMatch(/was not sent again/);
    expect(result.detail).toContain(conflict);
    expect(f.launchKeys).toEqual([]);
  }).pipe(Effect.provide(f.layer));
});

it.effect(
  "a linked launch replay reads only the existing continuation for its exact endpoints",
  () => {
    const away = EnvironmentId.make("away");
    const from = { environmentId: here, threadId: origin };
    const to = { environmentId: away, threadId: target };
    const request = { ...input, to: { type: "new" as const, environmentId: away } };
    const observation = {
      phase: "prepared",
      fingerprint: "same-request",
      registered: true,
      acknowledged: false,
      inlineReply: {
        version: 1,
        kind: "success",
        result: {
          threadId: target,
          projectId: liveThreadShell(target).projectId,
          modelSelection: liveThreadShell(target).modelSelection,
          runId: RunId.make("original-run"),
          status: "queued",
        },
      },
    } as const;
    const row: ObservationRow = {
      observation_key: "root",
      peer_environment_id: away,
      link_generation: "generation",
      session_id: "session",
      client_request_id: "forwarded-handoff-key",
      receiver_namespace: "client:session",
      kind: "launch",
      root_observation_key: "root",
      predecessor_observation_key: null,
      admission_id: null,
      attempt_id: null,
      recovered_revision: null,
      return_binding_json: encodeReturnBinding({
        rootObservationKey: "root",
        originThreadId: origin,
        returnRouteKey: "root",
        waiterGeneration: 0,
        waiterRunId: null,
      }),
      intent_json: encodeIntent(observation),
      result_json: null,
      state: "released",
      created_at: "now",
      updated_at: "now",
      terminal_at: "now",
    };
    const database = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* migration;
        yield* mirrorRevision;
        yield* handoffOffers;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL, updated_at TEXT)`;
        const payload = yield* encodeEffectFromJsonStringRecordedAppThreadJson(
          idleThreadProjection(liveThreadShell(origin)).thread,
        );
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${origin}, NULL, ${payload}, NULL)`;
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    const links = Links.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Environment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(here),
            getDescriptor: Effect.die("unused"),
          }),
          Layer.mock(Threads.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const store = yield* Links.LinkedThreads;
      const calls: string[] = [];
      const f = fixture(undefined, {
        links: { ...store, link: () => Effect.die("Replay must not write a continuation") },
        forwarding: (_scope, tool) => {
          calls.push(tool.name);
          return OriginDelivery.replayLaunch(row, observation, false) as never;
        },
      });
      const execute = Handoff.ThreadHandoff.pipe(
        Effect.flatMap((service) => service.execute(request, gate)),
        Effect.provide(f.layer),
      );
      // A same-thread ID on a different environment is not the requested continuation.
      yield* store.link(
        { type: "user" },
        {
          kind: "continuation",
          from,
          to: { ...to, environmentId: EnvironmentId.make("other") },
          basis: "manual",
        },
      );
      const missing = yield* execute;
      expect(missing.destination).toEqual(to);
      expect(missing.launch).toEqual({ runId: "original-run", status: "queued", replayed: true });
      expect(missing.link).toBeNull();
      const exact = yield* store.link(
        { type: "user" },
        {
          kind: "continuation",
          from,
          to,
          basis: "handoff",
          handoff: missing.handoff,
          reverse: "recorded",
        },
      );
      expect((yield* execute).link).toEqual(exact.link);
      yield* store.unlink({ type: "user" }, { linkId: exact.link.linkId });
      expect((yield* execute).link).toBeNull();
      expect(calls).toEqual(["t3_thread_launch", "t3_thread_launch", "t3_thread_launch"]);
    }).pipe(Effect.provide(links.pipe(Layer.provide(database))));
  },
);

it.effect("a retained linked handoff replays after its origin thread is renamed", () => {
  const away = EnvironmentId.make("away");
  const request: ThreadHandoffToolInput = {
    ...input,
    to: { type: "new", environmentId: away },
    message: "Continue here",
    sourceRefs: [{ kind: "file", ref: "design.md" }],
  };
  const initialShell = { ...liveThreadShell(origin), title: "Original title" };
  let originShell = initialShell;
  const sent: string[] = [];
  const services = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.succeed(Invocation.McpInvocationContext, scope),
    Layer.mock(Environment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(here),
      getDescriptor: Effect.succeed({
        environmentId: here,
        label: "Laptop",
      } as ExecutionEnvironmentDescriptor),
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () => Effect.sync(() => originShell),
      getThreadRecords: () => Effect.sync(() => idleThreadProjection(originShell)),
    }),
    Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(Orchestrator.OrchestratorMcpService)({}),
    Layer.mock(Launch.HandoffLaunch)({}),
    Layer.mock(PeerLinks.PeerLinks)({
      disabled: undefined,
      enabled: Effect.succeed(true),
      get: () => Effect.succeedNone,
    }),
    Layer.mock(OriginBindings.OriginPeerBindings)({
      current: (environmentId) =>
        Effect.succeed({
          environmentId,
          generation: "generation",
          receiverSessionId: "receiver-session",
          limits: OriginBindings.protocolLimits,
          peerLongPoll: false,
        }),
    }),
    Layer.mock(Peers.PeerMcpClient)({
      call: ({ tool, success }) => {
        sent.push(tool);
        const decode = Schema.decodeEffect(success);
        switch (tool) {
          case "orchestrator_capabilities":
            return decode({
              ...legacyCapabilities,
              features: {
                ...legacyCapabilities.features,
                remoteAdmissionObservationVersion: REMOTE_ADMISSION_OBSERVATION_VERSION,
              },
            }).pipe(Effect.orDie);
          case "t3_thread_launch":
            return decode({
              threadId: target,
              projectId: liveThreadShell(target).projectId,
              modelSelection: liveThreadShell(target).modelSelection,
              runId: RunId.make("original-run"),
              status: "queued",
            }).pipe(Effect.orDie);
          default:
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "No mirror" }),
            );
        }
      },
    }),
  );
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const payload = yield* encodeEffectFromJsonStringRecordedAppThreadJson(
        idleThreadProjection(initialShell).thread,
      );
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${origin}, ${initialShell.projectId}, ${initialShell.title}, 'codex',
        ${initialShell.runtimeMode}, ${initialShell.interactionMode},
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ${payload}
      )`;
    }),
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const layer = Handoff.layer.pipe(
    Layer.provide(Forwarding.layer.pipe(Layer.provide(OriginDelivery.layer))),
    Layer.provide(Links.layer),
    Layer.provideMerge(services),
    Layer.provide(database),
  );
  return Effect.gen(function* () {
    const handoff = yield* Handoff.ThreadHandoff;
    const first = yield* handoff.execute(request, gate);
    expect(first.destination).toEqual({ environmentId: away, threadId: target });
    expect(first.link?.handoff).toEqual(first.handoff);

    originShell = { ...initialShell, title: "Renamed origin" };
    const replay = yield* handoff.execute(request, gate);
    expect(replay).toEqual({
      ...first,
      mirror: { state: first.mirror.state, environmentId: away },
      launch: { ...first.launch, replayed: true },
    });
    const edits: ThreadHandoffToolInput[] = [
      { ...request, goal: "Changed goal" },
      { ...request, scope: "Changed scope" },
      { ...request, status: "Changed status" },
      { ...request, to: { ...request.to, title: "Changed destination title" } },
      { ...request, to: { ...request.to, environmentId: EnvironmentId.make("another-peer") } },
      { ...request, sourceRefs: [{ kind: "file", ref: "other.md" }] },
      { ...request, message: "Changed message" },
    ];
    for (const edited of edits) {
      const result = yield* handoff.execute(edited, gate);
      expect(result.destination).toBeNull();
      expect(result.detail).toContain("belongs to a different request");
    }
    expect(sent).toEqual(["orchestrator_capabilities", "t3_thread_launch", "t3_thread_link"]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a linked-new handoff preserves admission detail and ambiguous transport failures",
  () => {
    const remoteAdmission = {
      id: "pending-admission",
      bindingDigest: "c".repeat(64),
      status: "evaluating" as const,
    };
    const f = fixture(undefined, {
      forwarding: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Request outcome is unknown: route not found.",
            remoteAdmission,
          }),
        ),
    });
    return Effect.gen(function* () {
      const handoff = yield* Handoff.ThreadHandoff;
      const result = yield* handoff.execute(
        {
          ...input,
          to: { type: "new", environmentId: EnvironmentId.make("away") },
        },
        gate,
      );
      expect(result.delivery).toBe("unknown");
      expect(result.mirror.state).toBe("unknown");
      expect(result.detail).toContain("route not found");
      expect(result.remoteAdmission).toEqual(remoteAdmission);
      expect(result.link).toBeNull();
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("S3: a handoff to an existing thread keeps one send identity across credentials", () => {
  const away = EnvironmentId.make("away");
  const local: string[] = [];
  const remote: string[] = [];
  const credentialScope = (credential: string): Invocation.McpInvocationScope => ({
    ...scope,
    registryIssued: true,
    issuedAt: 1_700_000_000_000,
    requestNamespace: credential,
    thread: { ...scope.thread!, providerSessionId: credential },
  });
  const blocked = new Dispatch.OrchestratorThreadMessagesBlockedError({
    commandId: CommandId.make("blocked"),
    threadId: target,
  });
  const threads = Layer.unwrap(
    Effect.map(SqlClient.SqlClient, (sql) =>
      Layer.mock(Threads.ThreadManagementService)({
        remoteSendReceipts: acceptingSendReceipts(sql).remoteSendReceipts,
        getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        getThreadRecords: (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id))),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
        sendToThread: (command) => {
          local.push(command.commandId);
          return Effect.fail(blocked);
        },
      }),
    ),
  ).pipe(
    Layer.provide(
      Layer.effectDiscard(remoteSendReceiptsMigration).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
  const mcp = Orchestrator.layer.pipe(
    Layer.provide(layerMcpServerConfig),
    Layer.provide(
      Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        threads,
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
        Layer.mock(Projects.ProjectService)({}),
        Layer.mock(Secrets.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(GitDriver.GitVcsDriver)({}),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* Orchestrator.OrchestratorMcpService;
    const forwarding = yield* Forwarding.PeerForwarding;
    const f = fixture(undefined, { send: service.sendToThread, forwarding: forwarding.call });
    for (const environmentId of [undefined, away])
      for (const credential of ["credential-1", "credential-2"])
        yield* Effect.flatMap(Handoff.ThreadHandoff, (handoff) =>
          handoff.execute(
            {
              ...input,
              to: { ...input.to, ...(environmentId === undefined ? {} : { environmentId }) },
            },
            gate,
          ),
        ).pipe(
          Effect.provideService(Invocation.McpInvocationContext, credentialScope(credential)),
          Effect.provide(f.layer),
        );
    // One identity for each destination: the thread's, not the credential's.
    expect(local).toHaveLength(2);
    expect(local[1]).toBe(local[0]);
    expect(remote).toHaveLength(2);
    expect(remote[1]).toBe(remote[0]);
  }).pipe(
    Effect.provide(
      Forwarding.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            threads,
            Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone }),
            SqlitePersistence.layerMemory,
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              currentGeneration: () => Effect.succeedSome("original-link"),
              enabled: Effect.succeed(true),
              get: () => Effect.succeedNone,
            }),
            Layer.mock(Peers.PeerMcpClient)({
              call: (request) => {
                if (request.tool === "t3_thread_read")
                  return Effect.succeed({
                    remoteMessagePolicy: {
                      schemaVersion: "t3.linked-message-policy/v1",
                      authenticatedOrigin: true,
                      incomingAcceptance: true,
                    },
                  } as never);
                if (request.tool === "t3_thread_send")
                  remote.push(String(request.arguments.clientRequestId));
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Connection closed",
                  }),
                );
              },
            }),
          ),
        ),
        Layer.provideMerge(mcp),
      ),
    ),
  );
});
