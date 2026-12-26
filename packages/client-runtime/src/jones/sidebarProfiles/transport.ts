import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import { keepSubscribed } from "../sync/sessionResubscribe.ts";
import type { SidebarProfilesConnection, SidebarProfilesTransport } from "./controller.ts";

/** Uses only the captured session, so a reply is never credited to a replaced connection. */
export function createSidebarProfilesRpcTransport(
  resolveClient: (connection: SidebarProfilesConnection) => WsRpcProtocolClient | undefined,
): SidebarProfilesTransport {
  const client = (connection: SidebarProfilesConnection) => {
    const resolved = resolveClient(connection);
    if (!resolved) throw new Error("Sidebar profiles session unavailable");
    return resolved;
  };
  return {
    subscribe: (connection, onSnapshot) =>
      // A lost stream leaves the last snapshot in place until the next one arrives.
      keepSubscribed((onEnd) => {
        const abort = new AbortController();
        void Promise.resolve()
          .then(() =>
            Effect.runPromise(
              Stream.runForEach(client(connection)["sidebarProfiles.subscribe"]({}), (snapshot) =>
                Effect.sync(() => onSnapshot(snapshot)),
              ),
              { signal: abort.signal },
            ),
          )
          .then(() => onEnd(), onEnd);
        return () => abort.abort();
      }),
    put: async (connection, input) =>
      Effect.runPromise(client(connection)["sidebarProfiles.put"](input)),
  };
}
