import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";

export function subagentAccountDisplayName(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "displayName"> | undefined,
  driver: ProviderDriverKind | undefined,
): string | undefined {
  // Remote children carry their parent's instance ID, not a local account identity.
  if (!driver || driver === "remote") return undefined;
  return provider?.driver === driver ? resolveProviderInstanceDisplayName(provider) : undefined;
}
