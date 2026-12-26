import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { REUSABLE_DEV_SESSION_PREFIX, resolveReusableDevAuth } from "../../auth/ReusableDevAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";

const AssetSessionGrant = Schema.Struct({
  sessionId: AuthSessionId,
  scope: Schema.Literals([AuthFilesystemReadScope, AuthOrchestrationReadScope]),
});
export type AssetSessionGrant = typeof AssetSessionGrant.Type;

/** Older signed URLs have neither field and retain their original expiry. */
export const assetGrantClaimFields = {
  sessionGrant: Schema.optionalKey(AssetSessionGrant),
};

export class AssetGrantRevokedError extends Schema.TaggedError<AssetGrantRevokedError>()(
  "AssetGrantRevokedError",
  {},
) {
  override get message(): string {
    return "The session that issued this asset URL no longer grants access.";
  }
}

export class AssetSessionGrants extends Context.Service<
  AssetSessionGrants,
  {
    /** Requires a live session that still grants the signed permission. */
    readonly requireLive: (grant: AssetSessionGrant) => Effect.Effect<void, AssetGrantRevokedError>;
  }
>()("t3/jones/assets/AssetSessionGrants") {}

const make = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const devSessionId = resolveReusableDevAuth(yield* ServerConfig.ServerConfig)?.sessionId;
  const isLive = ({ sessionId, scope }: AssetSessionGrant) =>
    // A rotated dev credential's row is never revoked; its socket tickets stop, so its URLs do too.
    sessionId.startsWith(REUSABLE_DEV_SESSION_PREFIX) && sessionId !== devSessionId
      ? Effect.succeed(false)
      : sessions.watchInvalidation(sessionId, undefined, scope).pipe(
          Effect.flatMap((watch) => (watch === null ? Effect.succeed(false) : watch.admit)),
          Effect.scoped,
        );
  const requireLive = Effect.fn("AssetSessionGrants.requireLive")(function* (
    grant: AssetSessionGrant,
  ) {
    // A grant that cannot be confirmed is not served.
    const live = yield* isLive(grant).pipe(
      Effect.catchTags({
        SessionCredentialVerificationError: () =>
          Effect.logWarning("Could not confirm the session behind an asset URL.").pipe(
            Effect.as(false),
          ),
      }),
    );
    if (!live) return yield* new AssetGrantRevokedError();
  });
  return AssetSessionGrants.of({ requireLive });
});

export const layer = Layer.effect(AssetSessionGrants, make);
