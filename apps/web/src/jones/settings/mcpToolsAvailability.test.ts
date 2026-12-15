import { describe, expect, it } from "vite-plus/test";

import { environmentOffersMcpTools } from "./mcpToolsAvailability";

describe("environmentOffersMcpTools", () => {
  it("offers MCP server management with the Labs MCP gateway off or on", () => {
    expect(
      environmentOffersMcpTools({ serverConfig: { settings: { mcpGatewayEnabled: false } } }),
    ).toBe(true);
    expect(
      environmentOffersMcpTools({ serverConfig: { settings: { mcpGatewayEnabled: true } } }),
    ).toBe(true);
  });

  it("does not offer it for an environment whose server config is unknown", () => {
    expect(environmentOffersMcpTools({ serverConfig: null })).toBe(false);
  });
});
