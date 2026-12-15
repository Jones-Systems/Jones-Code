// oxlint-disable effecttsgo/node-builtin-import -- Vite configuration also loads before dependency installation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { cleanClientEndpoint, isJonesClient } from "../jones/clientEndpoint.ts";

export function remoteCacheUrl(root: string, env = process.env, home = NodeOS.homedir()) {
  // The Jones client never puts credentials in the URL (it is the OIDC audience); see clientEndpoint.ts.
  if (env.VP_REMOTE_CACHE_URL)
    return isJonesClient(env)
      ? cleanClientEndpoint(env.VP_REMOTE_CACHE_URL)
      : env.VP_REMOTE_CACHE_URL;
  try {
    const { endpoint, profile } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, ".task-cache.json"), "utf8"),
    );
    if (isJonesClient(env, profile))
      return typeof endpoint === "string" ? cleanClientEndpoint(endpoint) : undefined;
    const credentials = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, ".config/t3-task-cache/credentials.json"), "utf8"),
    );
    const credential = credentials[endpoint];
    if (
      typeof endpoint !== "string" ||
      typeof credential?.name !== "string" ||
      typeof credential.token !== "string"
    )
      return;
    const url = new URL(endpoint);
    url.username = credential.name;
    url.password = credential.token;
    return url.href;
  } catch {
    // Missing or damaged optional setup must not prevent ordinary project commands.
    return;
  }
}
