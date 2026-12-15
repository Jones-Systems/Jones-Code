import { decodeJwt, type JWTVerifyGetKey } from "jose";
import { authorize } from "../vendor/vite-plus-remote-cache-cloudflare/src/auth.ts";
import type { Scope } from "../vendor/vite-plus-remote-cache-cloudflare/src/database.ts";
import { HttpError } from "../vendor/vite-plus-remote-cache-cloudflare/src/errors.ts";
import { authorizeJonesCacheWrite } from "../jones/writerAuth.ts";
import { scopeMatchesPolicy, type WriterPolicy } from "../jones/writerPolicy.ts";

function audienceScope(request: Request, scope: Scope, telemetry = false, exactAudience = false) {
  const authorization = request.headers.get("authorization");
  if (!authorization || authorization.length > 16 * 1024) throw new HttpError(401, "invalid_token");
  let payload;
  try {
    payload = decodeJwt(authorization.slice(7));
  } catch {
    throw new HttpError(401, "invalid_token");
  }
  // The decoded base only selects policy; authorize verifies all claims and the signature.
  const branch =
    telemetry && payload.event_name === "pull_request" && typeof payload.base_ref === "string"
      ? `refs/heads/${payload.base_ref}`
      : scope.branch;
  let endpoint = scope.endpoint;
  // The Jones deployment's audience is the clean endpoint exactly; a credential-bearing one is refused.
  if (!exactAudience && typeof payload.aud === "string") {
    try {
      const audience = new URL(payload.aud);
      audience.username = "";
      audience.password = "";
      // Vite+ uses the configured URL, including read credentials, as its OIDC audience.
      if (audience.href.replace(/\/$/, "") === scope.endpoint.replace(/\/$/, ""))
        endpoint = payload.aud;
    } catch {
      // The verified authorization below rejects malformed and foreign audiences.
    }
  }
  return { ...scope, branch, endpoint, pull_requests: telemetry ? 1 : scope.pull_requests };
}

export async function authorizeCacheWrite(
  request: Request,
  scope: Scope,
  keys: JWTVerifyGetKey,
  policy?: WriterPolicy,
) {
  if (policy) return authorizeJonesCacheWrite(request, scope, keys, policy);
  return authorize(request, audienceScope(request, scope), keys);
}

export async function authorizeTelemetry(
  request: Request,
  scope: Scope,
  keys: JWTVerifyGetKey,
  policy?: WriterPolicy,
) {
  if (policy && !scopeMatchesPolicy(scope, policy, false)) throw new HttpError(403, "write_policy");
  await authorize(
    request,
    audienceScope(request, { ...scope, writes_enabled: 1 }, true, policy !== undefined),
    keys,
  );
  const payload = decodeJwt(request.headers.get("authorization")!.slice(7));
  return `github/${typeof payload.actor === "string" ? payload.actor : "unknown"}`;
}
