// oxlint-disable effecttsgo/node-builtin-import -- Check the MCP tool composition without starting a server.
import * as NodeFS from "node:fs";
import { assert, describe, it } from "@effect/vitest";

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
  "SidebarProfileTools.toolkit",
  "layerAgentSettingsToolkit",
  "layerErrorDeskToolkit",
  "UserResponseRequestToolkit",
  "OrganizationMetadataRegistrationLive",
  "RoutingIndexRegistrationLive",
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
  "ThreadChecklistTools.ThreadChecklistToolkit",
] as const;

describe("McpHttpServer layerTools", () => {
  it("is found in the upstream source", () => {
    assert.isAbove(layerTools.length, 0);
  });

  it.each(jonesRegistrations)("keeps the %s registration", (registration) => {
    assert.include(layerTools, registration);
  });
});
