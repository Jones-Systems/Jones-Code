import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as Preview from "../../../preview/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewControlsHandlers from "./handlers.ts";
import { PreviewControlsToolkit } from "./tools.ts";

it.effect("list and close require the preview capability before closing a tab", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("preview-controls-thread");
    const makeScope = (
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("preview-controls-environment"),
      requestNamespace: "preview-controls-provider-session",
      thread: {
        threadId,
        providerSessionId: "preview-controls-provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(capabilities),
      issuedAt: 0,
    });
    const manager = yield* Preview.make.pipe(
      Effect.provide(
        Layer.merge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-controls-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeCrypto.layer,
        ),
      ),
    );
    const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
    const layerBase = Layer.mergeAll(
      PreviewAutomationBroker.layer.pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
      Layer.succeed(Preview.PreviewManager, manager),
      McpToolAccessTestkit.liveThreadsLayer,
    );
    const toolkit = yield* PreviewControlsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
          Layer.provide(layerBase),
        ),
      ),
    );
    const call = <Name extends keyof typeof PreviewControlsToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(capabilities)),
        Effect.provide(layerBase),
      );

    for (const result of [
      yield* call("t3_preview_list", {}, []),
      yield* call("t3_preview_close", { tabId: tab.tabId }, []),
    ]) {
      expect(result).toMatchObject({
        _tag: "PreviewAutomationUnavailableError",
        capability: "preview",
        threadId,
      });
    }
    expect((yield* manager.list({ threadId })).sessions).toEqual([tab]);

    expect(yield* call("t3_preview_list", {}, ["preview"])).toMatchObject({
      sessions: [tab],
      nextCursor: null,
    });
    expect(yield* call("t3_preview_close", { tabId: tab.tabId }, ["preview"])).toEqual({});
    expect((yield* manager.list({ threadId })).sessions).toEqual([]);
  }),
);

it.effect("REC-R t3_preview_close retires the server target through the real broker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadId = ThreadId.make("preview-close-thread");
      const scope = {
        environmentId: EnvironmentId.make("preview-close-environment"),
        requestNamespace: "preview-close-session",
        thread: {
          threadId,
          providerSessionId: "preview-close-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["preview"] as const),
        issuedAt: 0,
      };
      const manager = yield* Preview.make.pipe(
        Effect.provide(
          Layer.merge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-close-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeCrypto.layer,
          ),
        ),
      );
      const broker = yield* PreviewAutomationBroker.make.pipe(Effect.provide(NodeServices.layer));
      const tab = yield* manager.open({ threadId, runtime: "server" });
      const tabId = PreviewTabId.make(tab.tabId);
      let evidence: PreviewAutomationBroker.PreviewAutomationRuntimeEvidence | null = {
        runtimeIdentity: {
          schemaVersion: 1,
          runtimeKind: "electron",
          runtimeInstanceId: "close-host",
          appVersion: "test",
          buildCommit: null,
        },
        attachmentGeneration: 1,
      };
      const routed: PreviewAutomationRequest[] = [];
      yield* Stream.runForEach(
        yield* broker.connect(
          {
            clientId: "close-host",
            environmentId: scope.environmentId,
            supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
          },
          {
            resolveRuntimeEvidence: () => Effect.sync(() => evidence),
          },
        ),
        (event) =>
          Effect.gen(function* () {
            if (event.type !== "request") return;
            routed.push(event.request);
            if (event.request.operation === "close") yield* manager.close({ threadId, tabId });
            yield* broker.respond({
              clientId: "close-host",
              connectionId: event.connectionId,
              requestId: event.request.requestId,
              ok: true,
              result: event.request.operation === "status" ? { tabId } : {},
            });
          }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* broker.invoke({ scope, operation: "status", tabId, input: {} });
      const dependencies = Layer.mergeAll(
        Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, broker),
        Layer.succeed(Preview.PreviewManager, manager),
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            enableAgentBrowserAccess: true,
          }),
        }),
      );
      const toolkit = yield* PreviewControlsToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const closed = yield* toolkit
        .handle("t3_preview_close", { tabId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(closed.at(-1)?.result).toEqual({});
      expect((yield* manager.list({ threadId })).sessions).toEqual([]);
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });
      expect(routed.at(-1)?.tabId).toBeUndefined();
      evidence = null;
      yield* broker.invoke({ scope, operation: "status", tabId, input: {} });
      expect(routed.at(-1)?.tabId).toBe(tabId);
    }),
  ).pipe(Effect.provide(NodeCrypto.layer)),
);
