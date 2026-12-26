/**
 * Puts the listed instances in that order among the places they already hold. Every other
 * instance, such as one another client just added, stays where it is.
 */
export function withProviderInstanceOrder<T>(
  instances: Readonly<Record<string, T>>,
  order: ReadonlyArray<string>,
): Readonly<Record<string, T>> {
  const listed = new Set(order.filter((id) => Object.hasOwn(instances, id)));
  const waiting = [...listed];
  const ids = Object.keys(instances);
  const next = ids.map((id) => (listed.has(id) ? waiting.shift()! : id));
  return next.every((id, index) => id === ids[index])
    ? instances
    : Object.fromEntries(next.map((id) => [id, instances[id]!]));
}
