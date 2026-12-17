export interface ManualThreadOverride {
  readonly environmentId: string;
  readonly threadId: string;
  readonly enabledAt: string;
  readonly reason?: string;
}

export function readManualThreadOverride(value: unknown): ManualThreadOverride | undefined {
  if (typeof value !== "object" || value === null) return;
  const { environmentId, threadId, enabledAt, reason } = value as Partial<ManualThreadOverride>;
  if (
    typeof environmentId !== "string" ||
    !environmentId.trim() ||
    typeof threadId !== "string" ||
    !threadId.trim() ||
    typeof enabledAt !== "string" ||
    !Number.isFinite(Date.parse(enabledAt))
  )
    return;
  return {
    environmentId: environmentId.trim(),
    threadId: threadId.trim(),
    enabledAt,
    ...(typeof reason === "string" && reason.trim() ? { reason: reason.trim() } : {}),
  };
}
