import * as Effect from "effect/Effect";
import type * as Mac from "effect/crypto/Mac";
import * as Option from "effect/Option";
import type { DesktopBackendInstance } from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopObservability from "../../app/DesktopObservability.ts";
import {
  jonesNativeBootstrapCredential,
  jonesPreparationAccessToken,
  prepareJonesQuit,
} from "./jonesNativePreparation.ts";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-quit-preparation",
);

export const prepareLocalBackendsForQuit = Effect.fn("desktop.quit.prepareLocalBackends")(
  function* (
    target?: DesktopBackendInstance,
  ): Effect.fn.Return<
    void,
    never,
    | DesktopBackendPool.DesktopBackendPool
    | DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth
    | Mac.Mac
  > {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    const instances = target === undefined ? yield* pool.list : [target];
    yield* Effect.forEach(
      instances,
      (instance) =>
        Effect.gen(function* () {
          if (!(yield* instance.snapshot).ready) return;
          const config = yield* instance.currentConfig;
          if (Option.isNone(config)) return;
          const listener = config.value.httpBaseUrl;
          if (
            listener.protocol !== "http:" ||
            !["127.0.0.1", "[::1]", "localhost"].includes(listener.hostname)
          ) {
            return;
          }
          // A feature-flag restart keeps the app running, so the primary backend must not mint a
          // desktop session: that would revoke the renderer's. Other backends stop only on quit.
          // The cached token skips the revocation check, which would not fit the 3 s budget; the
          // renderer's next connection attempt still replaces a revoked session.
          const accessToken =
            instance.id === DesktopBackendPool.PRIMARY_INSTANCE_ID
              ? yield* localAuth.getBearerToken
              : yield* Effect.flatMap(
                  jonesNativeBootstrapCredential(config.value.bootstrap),
                  (bootstrapToken) =>
                    // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- The catchCause below absorbs every failure and logs preparation as unavailable.
                    Effect.tryPromise(() =>
                      jonesPreparationAccessToken({
                        listener: listener.href,
                        bootstrapToken,
                        timeoutMs: 1500,
                      }),
                    ),
                );
          // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- The catchCause below absorbs every failure and logs preparation as unavailable.
          const result = yield* Effect.tryPromise(() =>
            prepareJonesQuit({ listener: listener.href, accessToken, timeoutMs: 1500 }),
          );
          yield* logInfo("backend quit preparation finished", {
            instanceId: instance.id,
            prepared: result.prepared,
            threadCount: result.threadCount,
          });
        }).pipe(
          Effect.catchCause(() =>
            logWarning("backend quit preparation unavailable", { instanceId: instance.id }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  },
  // Finalizers are uninterruptible; the preparation wait must still be bounded.
  Effect.interruptible,
  Effect.timeoutOption("3 seconds"),
  Effect.flatMap((result) =>
    Option.isNone(result) ? logWarning("backend quit preparation wait expired") : Effect.void,
  ),
  Effect.catchCause(() => logWarning("backend quit preparation unavailable")),
);
