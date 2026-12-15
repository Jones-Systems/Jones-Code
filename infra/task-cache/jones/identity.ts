// Jones-owned: the canonical identity of the Jones-Systems/Jones-Code shared task cache.
// The deployment profile, the strict OIDC writer policy and the D1 scope seeding all read
// these values so that none of them can disagree about which repository owns the cache.

/** The Worker serves exactly one namespace; `Cache.ts` hard-codes this route segment. */
export const scopeId = "t3code";
export const endpointPath = `/projects/${scopeId}`;

export const repository = {
  repository: "Jones-Systems/Jones-Code",
  repositoryId: "1394424242",
  repositoryOwnerId: "320115260",
  // Shared cache entries come only from this branch. Pull requests never write them.
  branch: "refs/heads/main",
} as const;

/** Alchemy stack, resource base name and dedicated Cloudflare state store of the Jones deployment. */
export const stackName = "JonesTaskCache";
export const baseName = "jones-task-cache";
export const stateStoreName = "jones-task-cache-state";

/** Header Vite+ sends (via `VP_REMOTE_CACHE_HEADER_X_JONES_TASK_CACHE_READ_TOKEN`) for read-only access. */
export const readTokenHeader = "x-jones-task-cache-read-token";

/** The one reader identity Jones CI uses. It can fetch artifacts and nothing else. */
export const ciReaderName = "ci-reader";
