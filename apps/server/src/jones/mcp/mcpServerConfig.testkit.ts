import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";

/** The attachments directory `OrchestratorMcpService.layer` reads, in a temporary home. */
export const layerMcpServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-mcp-service-",
}).pipe(Layer.provide(NodeServices.layer));
