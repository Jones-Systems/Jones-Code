export function sortEnvironmentOptions<
  T extends {
    readonly environmentId: string;
    readonly isPrimary: boolean;
    readonly label: string;
    readonly pinned?: boolean | undefined;
  },
>(
  options: readonly T[],
  order: readonly string[],
  { pinnedFirst = true }: { readonly pinnedFirst?: boolean } = {},
): T[] {
  const ranks = new Map(order.map((key, index) => [key, index]));
  return [...options].sort((a, b) => {
    // Pinned environments form their own section first; the saved order applies within each section.
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (pinnedFirst && aPinned !== bPinned) return aPinned ? -1 : 1;
    const rankA = ranks.get(a.environmentId) ?? Infinity;
    const rankB = ranks.get(b.environmentId) ?? Infinity;
    if (rankA !== rankB) return rankA - rankB;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
}
