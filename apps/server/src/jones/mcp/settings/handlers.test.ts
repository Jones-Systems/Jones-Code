import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Config from "../../../config.ts";
import * as Theme from "../../../environmentTheme.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import { liveThreadsLayer as threads } from "../../../mcp/McpToolAccess.testkit.ts";
import * as Executor from "../../../orchestration-v2/ThreadCommandExecutor.ts";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { descriptorOf, layerLinkingEnvironment } from "../../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Agent from "../../settings/AgentSettingsService.ts";
import { layerProjects } from "../../settings/AgentSettingsProjects.testkit.ts";
import * as Handlers from "./handlers.ts";
import { AgentSettingsToolkit } from "./tools.ts";

const localId = EnvironmentId.make("env:settings-local");
const remoteId = EnvironmentId.make("env:settings-remote");
const projectId = ProjectId.make("project:settings-remote");
const threadId = ThreadId.make("thread:settings");
const client = { sessionId: "fixture", label: "Settings fixture", access: "full-access" } as const;
const local: Invocation.McpInvocationScope = {
  environmentId: localId,
  client,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "settings-local",
};
const peer: Invocation.McpInvocationScope = {
  ...local,
  environmentId: remoteId,
  client: { ...client, linked: true },
};
const threadScope: Invocation.McpInvocationScope = {
  ...local,
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "fixture",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};
const peerProjectMetadata =
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- This isolated peer broker uses an outside client with no originating project to enrich. The settings service uses its real project database.
  Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedNone });

const handlers = (overrides: Parameters<typeof Settings.layerTest>[0]) =>
  Access.HandlersLayer.layer(Handlers.layer).pipe(
    Layer.provideMerge(threads),
    Layer.provide(Executor.layer),
    Layer.provide(
      Agent.layer.pipe(
        Layer.provide(
          Theme.layer.pipe(
            Layer.provide(Config.layerTest(process.cwd(), { prefix: "jones-mcp-agent-settings-" })),
          ),
        ),
        Layer.provide(Settings.layerTest(overrides)),
        Layer.provide(layerProjects([projectId])),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);

const last = <A, E, R>(effect: Effect.Effect<Stream.Stream<A, E, R>, E, R>) =>
  effect.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((results) => results.at(-1)),
  );

const at = (scope: Invocation.McpInvocationScope) =>
  Effect.provideService(Invocation.McpInvocationContext, scope);

it.effect("MCP enforces the environment write gate and redacts structured validation errors", () =>
  Effect.gen(function* () {
    const toolkit = yield* AgentSettingsToolkit;
    const readOnly = { ...local, client: { ...client, access: "read-only" as const } };
    const update = {
      environmentId: localId,
      set: { worktreeAllocation: "eager" },
    };
    expect(
      (yield* last(toolkit.handle("t3_settings_update", update)).pipe(at(readOnly)))?.isFailure,
    ).toBe(true);
    expect(
      (yield* last(toolkit.handle("t3_settings_update", update)).pipe(
        at({ ...local, client: { ...client, linked: true, access: "approval-required" } }),
      ))?.isFailure,
    ).toBe(true);
    expect(
      (yield* last(toolkit.handle("t3_settings_update", update)).pipe(at(threadScope)))?.isFailure,
    ).toBe(false);
    const read = yield* last(
      toolkit.handle("t3_settings_read", {
        keys: ["worktreeAllocation"],
      }),
    ).pipe(at(readOnly));
    expect(read?.result).toMatchObject({ entries: [{ value: "eager" }] });
    const refusal = yield* last(
      toolkit.handle("t3_settings_update", {
        set: { defaultRuntimeMode: "approval-required" },
      }),
    ).pipe(at(local));
    expect(refusal?.isFailure).toBe(true);
    expect(refusal?.encodedResult).toMatchObject({ code: "read_only", key: "defaultRuntimeMode" });
    const invalid = yield* last(
      toolkit.handle("t3_settings_update", {
        set: { deviceHosts: [{ invalid: "private-fixture" }] },
      }),
    ).pipe(at(local));
    expect(invalid?.encodedResult).toMatchObject({ code: "invalid_value" });
    expect(JSON.stringify(invalid?.encodedResult)).not.toContain("private-fixture");
  }).pipe(Effect.provide(handlers({}))),
);

it.effect("a linked caller with narrowed runtime authority cannot change settings", () =>
  Effect.gen(function* () {
    const toolkit = yield* AgentSettingsToolkit;
    const result = yield* last(
      toolkit.handle("t3_settings_update", {
        set: { workflowsEnabled: true },
      }),
    ).pipe(
      at({
        ...peer,
        client: {
          ...client,
          linked: true,
          narrowedTo: {
            runtimeMode: "approval-required",
            interactionMode: "default",
          },
        },
      }),
    );
    expect(result?.result).toMatchObject({ code: "capability_denied" });
  }).pipe(Effect.provide(handlers({}))),
);

it.effect("forwards scoped reads and updates once, with peer-owned settings and redaction", () =>
  Effect.gen(function* () {
    const receiver = yield* Layer.build(
      handlers({
        projectSettingsOverrides: { [projectId]: { worktreeAllocation: "eager" } },
        observability: {
          otlpTracesUrl: "https://telemetry.invalid/v1/traces?token=peer-secret",
          otlpMetricsUrl: "",
          otlpLogsUrl: "",
        },
      }),
    );
    const receiving = yield* AgentSettingsToolkit.pipe(Effect.provideContext(receiver));
    const calls: unknown[] = [];
    const call: PeerMcpClient.PeerMcpClient["Service"]["call"] = Effect.fn(
      "SettingsPeerFixture.call",
    )((input) => {
      const success: Schema.Decoder<(typeof input.success)["Type"]> = input.success;
      return Effect.gen(function* () {
        calls.push({ id: input.environmentId, name: input.tool, args: input.arguments });
        const params = yield* decodeJson(input.arguments);
        const result =
          input.tool === "t3_settings_update"
            ? yield* last(receiving.handle("t3_settings_update", params)).pipe(
                at(peer),
                Effect.provide(threads),
              )
            : yield* last(receiving.handle("t3_settings_read", params)).pipe(
                at(peer),
                Effect.provide(threads),
              );
        expect(result?.isFailure, JSON.stringify(result?.encodedResult)).toBe(false);
        return yield* Schema.decodeUnknownEffect(success)(result?.encodedResult);
      }).pipe(Effect.orDie);
    });
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provide(Layer.succeed(PeerMcpClient.PeerMcpClient, { call })),
      Layer.provide(layerLinkingEnvironment(descriptorOf(localId, "Local fixture"))),
      Layer.provide(peerProjectMetadata),
      Layer.provide(threads),
    );
    const sender = yield* Layer.build(handlers({}).pipe(Layer.provide(forwarding)));
    const sending = yield* AgentSettingsToolkit.pipe(Effect.provideContext(sender));
    const result = yield* last(
      sending.handle("t3_settings_read", {
        environmentId: remoteId,
        projectId,
        keys: ["worktreeAllocation"],
        writableOnly: true,
      }),
    ).pipe(at(local), Effect.provide(threads));
    expect(result?.result).toEqual({
      projectId,
      entries: [
        {
          key: "worktreeAllocation",
          value: "eager",
          access: "read_write",
          projectScopable: true,
          state: "overridden",
        },
      ],
    });
    expect(calls).toEqual([
      {
        id: remoteId,
        name: "t3_settings_read",
        args: { projectId, keys: ["worktreeAllocation"], writableOnly: true },
      },
    ]);
    const saved = yield* last(
      sending.handle("t3_settings_update", {
        environmentId: remoteId,
        projectId,
        reset: ["worktreeAllocation"],
      }),
    ).pipe(at(local), Effect.provide(threads));
    expect(saved?.result).toMatchObject({ entries: [{ state: "inherited" }] });
    const localRead = yield* last(
      sending.handle("t3_settings_read", {
        keys: ["worktreeAllocation"],
      }),
    ).pipe(at(local), Effect.provide(threads));
    expect(localRead?.result).toMatchObject({ entries: [{ value: "on-write" }] });
    const redacted = yield* last(
      sending.handle("t3_settings_read", {
        environmentId: remoteId,
        keys: ["observability"],
      }),
    ).pipe(at(local), Effect.provide(threads));
    expect(redacted?.isFailure).toBe(false);
    expect(JSON.stringify(redacted?.result)).not.toContain("peer-secret");
    const fenced = yield* last(
      sending.handle("t3_settings_read", { environmentId: remoteId }),
    ).pipe(at({ ...local, linkedEnvironments: false }), Effect.provide(threads));
    expect(fenced?.isFailure).toBe(true);
    expect(calls).toHaveLength(3);
  }),
);
