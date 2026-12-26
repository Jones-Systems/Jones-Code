import * as Effect from "effect/Effect";
import * as ServerConfig from "../../config.ts";
import * as CodexAdapter from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";

/**
 * Builds the Codex adapter for Jones cases that construct it directly. Upstream's adapter
 * records sampled usage under the server state directory and reads MCP tool approvals from
 * server settings when it is built; these cases use the real recorder and default settings.
 */
export const makeCodexAdapter = (options: Omit<CodexAdapter.CodexAdapterOptions, "sampleUsage">) =>
  CodexSampleUsage.CodexSampleUsage.pipe(
    Effect.provide(CodexSampleUsage.layer),
    Effect.provideService(ServerConfig.ServerConfig, options.serverConfig),
    Effect.flatMap((sampleUsage) => CodexAdapter.makeCodexAdapter({ ...options, sampleUsage })),
    Effect.provide(ServerSettings.layerTest()),
  );
