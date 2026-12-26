import { fetchRemoteSessionState } from "@t3tools/client-runtime/authorization";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import type * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";

const SESSION_CHECK_TIMEOUT_MS = 5_000;

/**
 * The server can end the desktop's process-lifetime local session (another device's "Revoke
 * other sessions", 30-day expiry). Only its explicit unauthenticated answer triggers one new
 * exchange; an unreachable backend keeps the token, leaving retries to the connection supervisor.
 */
export const currentLocalBearerToken = Effect.fn("desktop.jones.localSession.currentBearerToken")(
  function* <E>(input: {
    readonly pool: DesktopBackendPool.DesktopBackendPool["Service"];
    readonly httpClient: HttpClient.HttpClient;
    readonly getBearerToken: Effect.Effect<string, E>;
    /** Drops the cached token only while it is still `token`, so a newer session survives. */
    readonly forget: (token: string) => Effect.Effect<void>;
  }) {
    const token = yield* input.getBearerToken;
    const primary = (yield* input.pool.list).find(
      (instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID,
    );
    const config = primary === undefined ? Option.none() : yield* primary.currentConfig;
    if (Option.isNone(config)) return token;
    const revoked = yield* fetchRemoteSessionState({
      httpBaseUrl: config.value.httpBaseUrl.href,
      bearerToken: token,
      timeoutMs: SESSION_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, input.httpClient),
      Effect.map((state) => !state.authenticated),
      Effect.orElseSucceed(() => false),
    );
    if (!revoked) return token;
    yield* input.forget(token);
    return yield* input.getBearerToken;
  },
);
