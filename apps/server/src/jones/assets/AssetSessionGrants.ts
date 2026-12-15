/**
 * A signed asset URL names the session that minted it, and is served only while that session is
 * live by the rule that keeps its sockets open. Revoking a client or a peer, or letting its
 * session lapse, stops the URLs it holds at once instead of when they expire.
 */
import { AuthSessionId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { REUSABLE_DEV_SESSION_PREFIX, resolveReusableDevAuth } from "../../auth/ReusableDevAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";

/** Signed into every asset claim. URLs minted before it existed carry none and run to expiry. */
export const assetGrantClaimFields = {
  /** The session that minted the URL. */
  sessionId: Schema.optionalKey(AuthSessionId),
};

export class AssetGrantRevokedError extends Schema.TaggedError<AssetGrantRevokedError>()(
  "AssetGrantRevokedError",
  {},
) {
  override get message(): string {
    return "The session that issued this asset URL is no longer active.";
  }
}

export class AssetSessionGrants extends Context.Service<
  AssetSessionGrants,
  {
    /** Fails when the session was revoked or has lapsed, or its state cannot be read. */
    readonly requireLive: (sessionId: AuthSessionId) => Effect.Effect<void, AssetGrantRevokedError>;
  }
>()("t3/jones/assets/AssetSessionGrants") {}

const make = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const devSessionId = resolveReusableDevAuth(yield* ServerConfig.ServerConfig)?.sessionId;
  const isLive = (sessionId: AuthSessionId) =>
    // A rotated dev credential's row is never revoked; its socket tickets stop, so its URLs do too.
    sessionId.startsWith(REUSABLE_DEV_SESSION_PREFIX) && sessionId !== devSessionId
      ? Effect.succeed(false)
      : sessions.watchInvalidation(sessionId).pipe(
          Effect.flatMap((watch) => (watch === null ? Effect.succeed(false) : watch.admit)),
          Effect.scoped,
        );
  const requireLive = Effect.fn("AssetSessionGrants.requireLive")(function* (
    sessionId: AuthSessionId,
  ) {
    // A grant that cannot be confirmed is not served.
    const live = yield* isLive(sessionId).pipe(
      Effect.catchTags({
        SessionCredentialVerificationError: (cause) =>
          Effect.logWarning("Could not confirm the session behind an asset URL.", { cause }).pipe(
            Effect.as(false),
          ),
      }),
    );
    if (!live) return yield* new AssetGrantRevokedError();
  });
  return AssetSessionGrants.of({ requireLive });
});

export const layer = Layer.effect(AssetSessionGrants, make);
