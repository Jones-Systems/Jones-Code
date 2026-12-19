import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import { RoutingIndexMcpService } from "./RoutingIndexMcpService.ts";
import { RoutingIndexHandlersLive } from "./handlers.ts";
import { RoutingIndexToolkit } from "./tools.ts";

it.effect("requires orchestration capability before exposing owner text", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = Layer.succeed(RoutingIndexMcpService, {
      read: ({ limit }) =>
        Effect.sync(() => {
          calls++;
          expect(limit).toBe(1);
          return {
            threads: [],
            workstreams: [],
            returnedCount: 0,
            totalUnsettled: 0,
            truncated: false,
          };
        }),
    });
    const toolkit = yield* RoutingIndexToolkit.pipe(
      Effect.provide(
        Access.HandlersLayer.layer(RoutingIndexHandlersLive).pipe(Layer.provide(service)),
      ),
    );
    const invoke = (capabilities: ReadonlySet<Invocation.McpCapability>) =>
      toolkit.handle("t3_routing_index", { limit: 1 }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(service),
        Effect.provideService(Invocation.McpInvocationContext, {
          environmentId: EnvironmentId.make("local"),
          requestNamespace: "test",
          thread: undefined,
          client: undefined,
          capabilities,
          issuedAt: 1,
        }),
      );
    const denied = yield* invoke(new Set());
    expect(denied.at(-1)?.result).toMatchObject({
      _tag: "McpCapabilityUnavailableError",
      capability: "orchestration",
    });
    expect(calls).toBe(0);
    const allowed = yield* invoke(new Set(["orchestration"]));
    expect(allowed.at(-1)?.result).toMatchObject({ returnedCount: 0 });
    expect(calls).toBe(1);
    const { annotations } = RoutingIndexToolkit.tools.t3_routing_index;
    expect(Context.getOrUndefined(annotations, Tool.Readonly)).toBe(true);
    expect(Context.getOrUndefined(annotations, Tool.Destructive)).toBe(false);
  }),
);
