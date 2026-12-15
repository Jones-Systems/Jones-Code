import type { ProviderDriverKind } from "@t3tools/contracts";
import type { AccountAllowance } from "./policy.ts";

const UNKNOWN_RESET_COOLDOWN_MS = 5 * 60_000;
const limits = new Map<
  ProviderDriverKind,
  Map<
    string,
    {
      readonly resetsAt: number | null;
      readonly retryAt: number;
    }
  >
>();

export function recordReactiveAccountLimit(
  family: ProviderDriverKind,
  accountKey: string,
  resetsAt: number | null,
  now: number,
): void {
  if (resetsAt !== null && (!Number.isFinite(resetsAt) || resetsAt <= now || resetsAt >= 8.64e15))
    return;
  const familyLimits = limits.get(family) ?? new Map();
  for (const [key, limit] of familyLimits) {
    if (limit.retryAt <= now) familyLimits.delete(key);
  }
  const previous = familyLimits.get(accountKey);
  const retryAt = resetsAt ?? now + UNKNOWN_RESET_COOLDOWN_MS;
  // A result without a reset cannot erase a dated rejection from a native limit event.
  if (previous && (retryAt < previous.retryAt || (previous.resetsAt !== null && resetsAt === null)))
    return;
  familyLimits.set(accountKey, { resetsAt, retryAt });
  limits.set(family, familyLimits);
}

export function reactiveAccountLimit(
  family: ProviderDriverKind,
  accountKey: string,
  now: number,
): Extract<AccountAllowance, { status: "blocked" }> | undefined {
  const familyLimits = limits.get(family);
  const limit = familyLimits?.get(accountKey);
  if (!limit) return undefined;
  if (limit.retryAt <= now) {
    familyLimits?.delete(accountKey);
    return undefined;
  }
  return { status: "blocked", resetsAt: limit.resetsAt };
}
