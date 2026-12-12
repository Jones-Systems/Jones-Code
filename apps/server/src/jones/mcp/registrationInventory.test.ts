// oxlint-disable effecttsgo/node-builtin-import -- Check the MCP tool composition without starting a server.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";

// registrationComposition.test.ts covers only the orchestrator toolkit, and the upstream byte
// budget notices a removal only by its size. This inventory names every Jones registration that
// McpHttpServer's layerTools must keep merging. It catches a dropped registration, not a
// mis-wired one.
const source = NodeFS.readFileSync(new URL("../../mcp/McpHttpServer.ts", import.meta.url), "utf8");
const start = source.indexOf("export const layerTools = Layer.mergeAll(");
const end = source.indexOf("const enabledWhenFallbackClient", start);
const layerTools = start === -1 || end === -1 ? "" : source.slice(start, end);

const jonesRegistrations = [
  "layerWorkstreamToolkit",
  "UserResponseRequestToolkit",
  "OrganizationMetadataRegistrationLive",
  "ProviderUsageLimitsRegistrationLive",
  "layerStorageCleanupReportToolkit",
  "layerHostStartAdmissionToolkit",
  "SettlementRestoreRegistrationLive",
  "RemoteAdmissionCancel.toolkit",
  "RequestManagementMcp.toolkit",
  "RemoteAdmissionProtocol.toolkit",
  "DecisionSnapshotToolkitRegistrationLive",
  "FleetCheckpointToolkit",
  "layerThreadSelfConfigurationToolkit",
] as const;

it("McpHttpServer layerTools keeps every Jones registration", () => {
  assert.isAbove(layerTools.length, 0);
  const missing = jonesRegistrations.filter((registration) => !layerTools.includes(registration));
  assert.deepEqual(missing, []);
});
