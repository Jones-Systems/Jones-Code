/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as Config from "../../config.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as Bridge from "../../orchestration-v2/QueueCompatibility.ts";
import * as Launch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Clones from "../../project/ProjectCloneTracker.ts";
import * as Projects from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as SupersededTerminalTrace from "../orchestration/SupersededTerminalTrace.ts";
import migration from "../persistence/Migrations/186_JonesIngressProvenanceGuardHolds.ts";
import { layer as ingressLayer } from "./IngressProvenanceService.ts";
import * as Store from "./store.ts";

const voiceClaim = {
  channel: "voice_wake",
  trustTier: "ambient_voice",
  originLabel: "Voice · MacBook",
  transcriptExcerpt: "clean up the worktrees",
} as const;
const typedClaim = {
  channel: "interactive_ui",
  trustTier: "interactive_authenticated",
  originLabel: "Manual · MacBook",
} as const;

const command = (patch: Record<string, unknown> = {}) => ({
  type: "thread.turn.start",
  commandId: "queue-test",
  threadId: "queue-thread",
  createdAt: "2000-01-01T00:00:00.000Z",
  runtimeMode: "full-access",
  interactionMode: "default",
  message: { messageId: "queue-message", role: "user", text: "Resume", attachments: [] },
  ...patch,
});

const session = (subject: string) => ({
  subject,
  method: "bearer",
  scopes: [AuthOrchestrationOperateScope],
});

const configLayer = Config.layerTest(process.cwd(), { prefix: "queue-ingress-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const withBridge = <A, E>(
  body: (
    bridge: Bridge.QueueCompatibility["Service"],
    received: OrchestrationV2ServerCommand[],
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const received: OrchestrationV2ServerCommand[] = [];
    yield* migration;
    const projections = Layer.mock(ProjectionStoreV2)({});
    const services = Layer.mergeAll(
      Layer.mock(DocumentText.DocumentText)({
        ensure: (path) => Effect.succeed(new Map<string, string>().get(path)),
      }),
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(null),
        dispatch: (input) => {
          received.push(input);
          return Effect.succeed({ sequence: 42, storedEvents: [] });
        },
      }),
      Layer.mock(Launch.ThreadLaunchService)({}),
      Layer.mock(Projects.ProjectService)({}),
      Layer.mock(Clones.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
      Layer.mock(EffectOutbox.EffectOutboxV2)({
        listByThreadId: () => Effect.succeed([]),
        awaitCompletion: () => Effect.void,
      }),
      Layer.mock(Sink.EventSinkV2)({
        latestSequence: () => Effect.succeed(42),
        supersededTerminalTrace: SupersededTerminalTrace.make(),
      }),
      ingressLayer.pipe(Layer.provide(projections)),
    );
    const bridge = yield* Bridge.QueueCompatibility.pipe(
      Effect.provide(Bridge.layer.pipe(Layer.provide(services))),
    );
    return yield* body(bridge, received);
  }).pipe(
    Effect.provide(Layer.mergeAll(configLayer, NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

const recorded = Store.readIngress("queue-test");

it.effect(
  "records a voice claim from a voice credential and leaves the upstream command alone",
  () =>
    withBridge((bridge, received) =>
      Effect.gen(function* () {
        yield* bridge.dispatch(command({ ingressProvenance: voiceClaim }), "http", {
          session: session("voice-macbook"),
        });
        const row = yield* recorded;
        assert.strictEqual(row?.provenance.channel, "voice_wake");
        assert.strictEqual(row?.provenance.trustTier, "ambient_voice");
        assert.strictEqual(row?.provenance.transcriptExcerpt, "clean up the worktrees");
        assert.strictEqual(row?.principalKind, "voice_token");
        assert.strictEqual(row?.messageId, "queue-message");
        assert.lengthOf(received, 1);
        assert.notProperty(received[0] ?? {}, "ingressProvenance");
        // The upstream attribution keeps its meaning; provenance is recorded beside it.
        assert.strictEqual((received[0] as { createdBy?: string }).createdBy, "user");
        assert.strictEqual((received[0] as { creationSource?: string }).creationSource, "web");
      }),
    ),
);

it.effect("keeps a typed message from an interactive session authenticated", () =>
  withBridge((bridge) =>
    Effect.gen(function* () {
      yield* bridge.dispatch(command({ ingressProvenance: typedClaim }), "http", {
        session: session("desktop-bootstrap"),
      });
      const row = yield* recorded;
      assert.strictEqual(row?.provenance.trustTier, "interactive_authenticated");
      assert.strictEqual(row?.principalKind, "interactive_ui");
    }),
  ),
);

it.effect("records a dispatch without provenance as unattested, whoever sent it", () =>
  withBridge((bridge) =>
    Effect.gen(function* () {
      yield* bridge.dispatch(command(), "http", { session: session("desktop-bootstrap") });
      const row = yield* recorded;
      assert.strictEqual(row?.provenance.channel, "unattested");
      assert.strictEqual(row?.provenance.trustTier, "unattested");
    }),
  ),
);

it.effect("never lets a claim outrank the credential that carried it", () =>
  withBridge((bridge) =>
    Effect.gen(function* () {
      // A legacy websocket dispatch with no session, and an agent's session, both claim to be typed.
      yield* bridge.dispatch(command({ ingressProvenance: typedClaim }), "legacy_websocket");
      const unknown = yield* recorded;
      assert.strictEqual(unknown?.provenance.trustTier, "unattested");

      yield* bridge.dispatch(
        command({
          commandId: "queue-agent",
          message: { messageId: "agent-message", role: "user", text: "Resume", attachments: [] },
          ingressProvenance: typedClaim,
        }),
        "http",
        { session: session("mcp-client") },
      );
      const agent = yield* Store.readIngress("queue-agent");
      assert.strictEqual(agent?.provenance.trustTier, "autonomous");
      assert.strictEqual(agent?.provenance.channel, "mcp_agent");
    }),
  ),
);
