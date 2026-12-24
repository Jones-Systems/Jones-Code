import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpEnvironmentTarget } from "@t3tools/contracts/orchestratorMcp";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as HostStartAdmissionBroker from "./HostStartAdmissionBroker.ts";
import {
  HostStartAdmissionReadTool,
  HostStartAdmissionSetTool,
  HostStartAdmissionToolkit,
  hostStartAdmissionHandlers,
} from "./tools.ts";

const ENV_ID = EnvironmentId.make("env-host-admission-test");

const makeTestLayer = () => {
  const brokerLayer = HostStartAdmissionBroker.layerWithOptions({
    policy: HostStartAdmissionBroker.resolveHostAdmissionPolicy({ os: "linux" }),
  });

  const envLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getDescriptor: Effect.succeed({
        environmentId: ENV_ID,
        label: "Test Server",
        platform: { os: "linux", arch: "arm64", machine: "server" },
        serverVersion: "0.1.0-test",
        capabilities: {},
      }),
      updateLabel: () => Effect.die("unused"),
      setCloudflaredPublicUrl: () => Effect.die("unused"),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  );

  const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: ENV_ID,
    capabilities: new Set(["orchestration"]),
    client: {
      clientId: "client-test",
      name: "Test Client",
      access: "full-access",
    },
    linkedEnvironments: true,
  } as unknown as McpInvocationContext.McpInvocationContext["Service"]);

  const threadMgmtLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    ThreadManagementService.ThreadManagementService.of({
      getThreadShell: () => Effect.succeed(null),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
  );

  const baseDeps = Layer.mergeAll(brokerLayer, envLayer, scopeLayer, threadMgmtLayer);

  return McpToolAccess.HandlersLayer.layer(hostStartAdmissionHandlers).pipe(
    Layer.provideMerge(baseDeps),
  );
};

describe("HostStartAdmission MCP tools", () => {
  it("declares OrchestratorMcpEnvironmentTarget on both tools for linked-environment forwarding", () => {
    assert.strictEqual(
      HostStartAdmissionReadTool.parametersSchema.fields.environmentId,
      OrchestratorMcpEnvironmentTarget,
    );
    assert.strictEqual(
      HostStartAdmissionSetTool.parametersSchema.fields.environmentId,
      OrchestratorMcpEnvironmentTarget,
    );
  });

  it.effect("reads and switches live host start admission modes via MCP", () =>
    Effect.gen(function* () {
      const toolkit = yield* HostStartAdmissionToolkit;
      const runTool = <Name extends "t3_host_start_admission_read" | "t3_host_start_admission_set">(
        name: Name,
        input: Parameters<typeof toolkit.handle<Name>>[1],
      ) =>
        toolkit.handle(name, input).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)!),
        );

      const initial = yield* runTool("t3_host_start_admission_read", {});
      assert.isFalse(initial.isFailure);
      expect(initial.result).toMatchObject({
        environmentId: ENV_ID,
        label: "Test Server",
        hostStartAdmission: {
          mode: "standard",
          batchCap: 10,
          cooldownMs: 10_000,
        },
      });

      const fast = yield* runTool("t3_host_start_admission_set", { mode: "fast" });
      assert.isFalse(fast.isFailure);
      expect(fast.result).toMatchObject({
        hostStartAdmission: {
          mode: "fast",
          batchCap: 20,
          cooldownMs: 5_000,
        },
      });

      const custom = yield* runTool("t3_host_start_admission_set", {
        mode: "custom",
        custom: { batchCap: 35, cooldownMs: 2_500 },
      });
      assert.isFalse(custom.isFailure);
      expect(custom.result).toMatchObject({
        hostStartAdmission: {
          mode: "custom",
          batchCap: 35,
          cooldownMs: 2_500,
        },
      });

      const invalid = yield* runTool("t3_host_start_admission_set", {
        mode: "fast",
        custom: { batchCap: 25 },
      });
      assert.isTrue(invalid.isFailure);
      expect(invalid.result).toMatchObject({ code: "invalid_request" });

      const restored = yield* runTool("t3_host_start_admission_set", { mode: "standard" });
      assert.isFalse(restored.isFailure);
      expect(restored.result).toMatchObject({
        hostStartAdmission: {
          mode: "standard",
          batchCap: 10,
          cooldownMs: 10_000,
        },
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
