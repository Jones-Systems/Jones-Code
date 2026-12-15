import * as NodeChildProcess from "node:child_process";

const readHeader = "VP_REMOTE_CACHE_HEADER_X_JONES_TASK_CACHE_READ_TOKEN";

function cleanEndpoint(value) {
  // Reject userinfo, query strings, fragments and characters URL may silently normalize.
  return (
    /^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/u.test(value) &&
    URL.canParse(value) &&
    !/\p{Cc}/u.test(value)
  );
}

export function typecheckEnvironment({
  JONES_TASK_CACHE_MODE: requestedMode,
  JONES_TASK_CACHE_URL: endpoint,
  T3_TASK_CACHE_READ_TOKEN: token,
  ACTIONS_ID_TOKEN_REQUEST_URL: oidcUrl,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
  ...env
}) {
  for (const name of Object.keys(env)) {
    if (name.startsWith("VP_REMOTE_CACHE_")) delete env[name];
  }
  env.VP_REMOTE_CACHE = "off";
  if (!endpoint || !token) return env;

  if (!cleanEndpoint(endpoint) || /[^!-~]/u.test(token)) return env;
  if (requestedMode === "read-write" && oidcUrl && oidcToken) {
    env.ACTIONS_ID_TOKEN_REQUEST_URL = oidcUrl;
    env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = oidcToken;
  } else if (requestedMode !== "read") {
    return env;
  }

  env.VP_REMOTE_CACHE = requestedMode;
  env.VP_REMOTE_CACHE_URL = endpoint;
  // Vite+ sends this header on cache requests and keeps Authorization available for OIDC on /store.
  env[readHeader] = token;
  return env;
}

if (import.meta.main) {
  const env = typecheckEnvironment(process.env);
  console.log(`Typecheck remote task cache mode: ${env.VP_REMOTE_CACHE}`);
  const result = NodeChildProcess.spawnSync("vpr", ["typecheck"], { env, stdio: "inherit" });
  if (result.error) console.error(result.error.message);
  if (result.signal) process.kill(process.pid, result.signal);
  process.exitCode = result.status ?? 1;
}
