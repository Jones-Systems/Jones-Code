const PLACEMENT_PROGRESS_TIMEOUT_MS = 10_000;
const owners = new Map<string, symbol>();

export function personalPlacementPending(threads: readonly { readonly environmentId: string }[]) {
  return threads.some(({ environmentId }) => owners.has(environmentId));
}

export type PlacementWrite = <T>(write: () => Promise<T>) => Promise<T | undefined>;

/** Keep the operation's environments fenced until an outstanding write actually finishes. */
export async function runPersonalPlacement(
  threads: readonly { readonly environmentId: string }[],
  onWaiting: () => void,
  place: (write: PlacementWrite) => Promise<boolean>,
): Promise<boolean> {
  if (personalPlacementPending(threads)) return false;
  const environments = new Set(threads.map(({ environmentId }) => environmentId));
  const owner = Symbol();
  for (const id of environments) owners.set(id, owner);
  const release = () => {
    for (const id of environments) {
      if (owners.get(id) === owner) owners.delete(id);
    }
  };
  let abandoned = false;
  try {
    return await place(async (write) => {
      if (abandoned) return undefined;
      const pending = write();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => {
              abandoned = true;
              void pending.then(release, release);
              onWaiting();
              resolve(undefined);
            }, PLACEMENT_PROGRESS_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
  } finally {
    if (!abandoned) release();
  }
}
