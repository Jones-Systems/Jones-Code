import { EnvironmentId, OrchestratorMcpEnvironmentTarget, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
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

  const executorLayer = Layer.succeed(
    ThreadCommandExecutor.ThreadCommandExecutor,
    ThreadCommandExecutor.ThreadCommandExecutor.of({
      withLock: (_threadId: ThreadId, effect) => effect,
    } as unknown as ThreadCommandExecutor.ThreadCommandExecutor["Service"]),
  );

  const baseDeps = Layer.mergeAll(
    brokerLayer,
    envLayer,
    scopeLayer,
    threadMgmtLayer,
    executorLayer,
  );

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
      if (!initial.isFailure) {
        assert.equal(initial.result.environmentId, ENV_ID);
        assert.equal(initial.result.label, "Test Server");
        assert.equal(initial.result.hostStartAdmission?.mode, "standard");
        assert.equal(initial.result.hostStartAdmission?.batchCap, 10);
        assert.equal(initial.result.hostStartAdmission?.cooldownMs, 10_000);
      }

      const fast = yield* runTool("t3_host_start_admission_set", { mode: "fast" });
      assert.isFalse(fast.isFailure);
      if (!fast.isFailure) {
        assert.equal(fast.result.hostStartAdmission.mode, "fast");
        assert.equal(fast.result.hostStartAdmission.batchCap, 20);
        assert.equal(fast.result.hostStartAdmission.cooldownMs, 5_000);
      }

      const custom = yield* runTool("t3_host_start_admission_set", {
        mode: "custom",
        custom: { batchCap: 35, cooldownMs: 2_500 },
      });
      assert.isFalse(custom.isFailure);
      if (!custom.isFailure) {
        assert.equal(custom.result.hostStartAdmission.mode, "custom");
        assert.equal(custom.result.hostStartAdmission.batchCap, 35);
        assert.equal(custom.result.hostStartAdmission.cooldownMs, 2_500);
      }

      const invalid = yield* runTool("t3_host_start_admission_set", {
        mode: "fast",
        custom: { batchCap: 25 },
      });
      assert.isTrue(invalid.isFailure);
      if (invalid.isFailure) {
        assert.equal(invalid.result.code, "invalid_request");
      }

      const restored = yield* runTool("t3_host_start_admission_set", { mode: "standard" });
      assert.isFalse(restored.isFailure);
      if (!restored.isFailure) {
        assert.equal(restored.result.hostStartAdmission.mode, "standard");
        assert.equal(restored.result.hostStartAdmission.batchCap, 10);
        assert.equal(restored.result.hostStartAdmission.cooldownMs, 10_000);
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
