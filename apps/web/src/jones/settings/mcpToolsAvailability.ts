/**
 * Whether Settings → Tools applies to an environment. MCP server management (add, edit, remove,
 * import, sign-out) is available whenever the environment's server config is known; the Labs MCP
 * gateway switch only governs T3-held sign-ins and agent use of them, so it is deliberately not
 * part of this decision. The Tools page itself keeps the per-environment read-only, managed-policy
 * and project-scope restrictions and tells the user what the gateway being off affects.
 */
export function environmentOffersMcpTools(environment: {
  readonly serverConfig: unknown;
}): boolean {
  return environment.serverConfig !== null;
}
