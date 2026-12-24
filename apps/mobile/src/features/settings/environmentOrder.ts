import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export function sameEnvironmentOrder(
  left: readonly EnvironmentId[],
  right: readonly EnvironmentId[],
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function moveEnvironment(
  order: readonly EnvironmentId[],
  from: number,
  to: number,
): readonly EnvironmentId[] {
  const moved = order[from];
  if (moved === undefined || to < 0 || to >= order.length || from === to) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function environmentDropIndex(
  order: readonly EnvironmentId[],
  heights: ReadonlyMap<EnvironmentId, number>,
  from: number,
  translation: number,
): number {
  const step = translation > 0 ? 1 : -1;
  let to = from;
  let remaining = Math.abs(translation);
  while (to + step >= 0 && to + step < order.length) {
    const height = heights.get(order[to + step]!) ?? 0;
    if (height === 0 || remaining < height / 2) break;
    remaining -= height;
    to += step;
  }
  return to;
}
