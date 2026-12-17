/**
 * Settings → Tools applies whenever the environment's server config is known; the Labs MCP
 * gateway switch is deliberately not part of this decision.
 */
export function environmentOffersMcpTools(environment: {
  readonly serverConfig: unknown;
}): boolean {
  return environment.serverConfig !== null;
}
