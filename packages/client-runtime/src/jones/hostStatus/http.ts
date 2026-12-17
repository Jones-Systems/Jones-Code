import * as Effect from "effect/Effect";
import { RemoteEnvironmentAuthorization } from "../../authorization/service.ts";
import type { PreparedConnection } from "../../connection/model.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";
import { hedgeIdempotentRequest } from "../../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../../state/environmentHttpAuth.ts";

export const fetchEnvironmentHostStatus = Effect.fn("HostStatusHttp.fetchEnvironmentHostStatus")(
  function* (prepared: PreparedConnection) {
    const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
    // Hedge the full authenticated request so each attempt signs its own fresh DPoP proof
    // while still recovering quickly from Tailscale post-wake black-holed connections.
    return yield* hedgeIdempotentRequest(
      executeAuthenticatedEnvironmentHttpRequest({
        prepared,
        group: "hostStatus",
        method: "GET",
        url: (urls) => urls.snapshot(),
        timeoutMs: 8_000,
        signer,
        remoteAuthorization,
        request: ({ client, headers }) => client.snapshot({ headers }),
      }),
    );
  },
);
