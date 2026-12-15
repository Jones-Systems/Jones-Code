// Jones-owned: strict OIDC authorization for shared cache writes. The vendored `authorize` runs
// first; this adds the pinned scope, no pull-request writers and a workflow allowlist. Loaded only
// through protocol.ts, so Node never evaluates it while deploying.
import type { JWTVerifyGetKey } from "jose";
import {
  authorize,
  type WriteIdentity,
} from "../vendor/vite-plus-remote-cache-cloudflare/src/auth.ts";
import type { Scope } from "../vendor/vite-plus-remote-cache-cloudflare/src/database.ts";
import { HttpError } from "../vendor/vite-plus-remote-cache-cloudflare/src/errors.ts";
import { scopeMatchesPolicy, type WriterPolicy } from "./writerPolicy.ts";

const denied = () => new HttpError(403, "write_policy");

export async function authorizeJonesCacheWrite(
  request: Request,
  scope: Scope,
  keys: JWTVerifyGetKey,
  policy: WriterPolicy,
): Promise<WriteIdentity> {
  // A drifted D1 row (another repository, another branch, pull_requests = 1, a credentialed
  // endpoint) denies every write instead of widening who may publish.
  if (!scopeMatchesPolicy(scope, policy, true)) throw denied();
  // `pull_requests: 0` makes the vendored check accept only `push` runs of the scope's branch.
  // The audience must equal the clean endpoint exactly: no credential-bearing audience is honored.
  const identity = await authorize(request, { ...scope, pull_requests: 0 }, keys);
  if (
    identity.event_name !== "push" ||
    identity.workflow_ref === undefined ||
    !policy.workflowRefs.includes(identity.workflow_ref)
  )
    throw denied();
  return identity;
}
