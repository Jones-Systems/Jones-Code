import * as Effect from "effect/Effect";

import { ServerConfig } from "../../../config.ts";
import * as CodexSampleUsage from "../../../usage/CodexSampleUsage.ts";

/**
 * Upstream's Codex adapter records sample usage beside the server state. Jones suites that build
 * the adapter directly use the real recorder over their own synthetic server config.
 */
export const sampleUsageFor = (serverConfig: ServerConfig["Service"]) =>
  CodexSampleUsage.CodexSampleUsage.pipe(
    Effect.provide(CodexSampleUsage.layer),
    Effect.provideService(ServerConfig, serverConfig),
  );
