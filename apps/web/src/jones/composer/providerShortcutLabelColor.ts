import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { antigravityWindowGroup } from "@t3tools/shared/usageLimits";

export function providerShortcutLabelColor(
  driverKind: ProviderDriverKind,
  limits: ServerProviderUsageLimits | undefined,
): string {
  if (!limits || limits.unavailable) return "white";

  // Antigravity meters Claude and GPT models in a separate pool that does not limit Gemini,
  // so that pool (rank 1) must not make the account look used up.
  const windows =
    driverKind === "antigravity"
      ? limits.windows.filter((window) => antigravityWindowGroup(window).rank !== 1)
      : limits.windows;
  if (windows.length === 0) return "white";

  // The tightest of these quotas determines the account's remaining capacity.
  const remaining = 100 - Math.max(...windows.map((window) => window.usedPercent));
  if (remaining >= 50) return "#72df9c";
  if (remaining >= 25) return "#f2d46c";
  if (remaining >= 10) return "#ffa05e";
  return "#ff747d";
}
