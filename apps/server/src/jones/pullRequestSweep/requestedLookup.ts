/** Sweep groups are one pull request read with one project's credentials. */
export const sweepGroupKey = (projectId: string, pullRequestKey: string) =>
  `${projectId}\0${pullRequestKey}`;

const pullRequestKeyOf = (groupKey: string) => groupKey.slice(groupKey.indexOf("\0") + 1);

/**
 * What a sweep for requested pull requests has to load: the new requests, plus the earlier ones
 * still waiting for a successful read. Every other link stays with the next full sweep.
 */
export const requestedLookup = (
  pendingRequests: Iterable<string>,
  requestedGroups: Iterable<string>,
) => {
  const keys = new Set(pendingRequests);
  for (const group of requestedGroups) keys.add(pullRequestKeyOf(group));
  return {
    keys,
    /** Pull request keys end in `#<number>`. */
    numbers: [...new Set([...keys].map((key) => Number(key.slice(key.lastIndexOf("#") + 1))))],
    covers: (groupKey: string) => keys.has(pullRequestKeyOf(groupKey)),
  };
};
