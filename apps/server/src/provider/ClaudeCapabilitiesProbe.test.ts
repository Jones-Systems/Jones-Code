import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeWorkspaceSnapshot,
  readClaudeQueryUsage,
  probeClaudeCapabilities,
} from "./ClaudeProvider.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NonBlockingSpawner from "../process/NonBlockingSpawner.ts";
import * as TestClock from "effect/testing/TestClock";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it("isolates Claude Auto from ambient settings, tools, and MCP", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: {
      HOME: "/home/user",
      CLAUDE_CONFIG_DIR: "/synthetic/account",
      ENABLE_CLAUDEAI_MCP_SERVERS: "true",
      CLAUDE_CODE_PLUGIN_DIRS: "/synthetic/inline-plugin",
    },
    cwd: "/synthetic/project",
    managedMcpConfig: false,
    spawnVia: undefined,
    autoRouting: true,
  });
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.plugins, []);
  assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.settings, {
    disableAllHooks: true,
    env: { CLAUDE_CODE_PLUGIN_DIRS: "" },
  });
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(options.env?.CLAUDE_CODE_PLUGIN_DIRS, "");
  assert.equal(options.env?.CLAUDE_CONFIG_DIR, "/synthetic/account");
});

it.effect("refuses the Claude Auto probe before SDK startup when MCP is managed", () =>
  Effect.gen(function* () {
    const settings = yield* decodeClaudeSettings({ binaryPath: "/synthetic/claude" });
    const result = yield* probeClaudeCapabilities(
      settings,
      {},
      "/synthetic/project",
      true,
      true,
    ).pipe(Effect.result);
    assert.equal(Result.isFailure(result), true);
    if (Result.isFailure(result)) {
      assert.equal(result.failure.message, "Claude capability probe managedMcp failed.");
    }
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          exists: (file) => Effect.succeed(file.endsWith("managed-mcp.json")),
        }),
        Path.layer,
        NonBlockingSpawner.layer.pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);

it.effect("bounds the Claude Auto usage control when an older CLI does not reply", () =>
  Effect.gen(function* () {
    const usage = yield* readClaudeQueryUsage({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => new Promise(() => {}),
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("4 seconds");
    assert.isUndefined(yield* Fiber.join(usage));
  }),
);

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
