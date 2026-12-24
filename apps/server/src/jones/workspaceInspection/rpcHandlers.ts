import {
  SourceReadGrantError,
  type SetSourceReadGrantInput,
} from "@t3tools/contracts/jones/workspaceInspection";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";

export function workspaceInspectionRpcHandlers(sql: SqlClient.SqlClient) {
  const grants = makePeerLinkSourceReadGrants(sql);
  const unavailable = () => new SourceReadGrantError({ reason: "unavailable" });
  return {
    [WS_METHODS.peerLinksGetSourceReadGrants]: () =>
      grants.list().pipe(
        Effect.map((grants) => ({ grants })),
        Effect.mapError(unavailable),
      ),
    [WS_METHODS.peerLinksSetSourceReadGrant]: (input: SetSourceReadGrantInput) =>
      grants.set(input).pipe(
        Effect.mapError(unavailable),
        Effect.filterOrFail(
          (grant) => grant !== null && grant !== "conflict",
          (grant) =>
            new SourceReadGrantError({
              reason: grant === "conflict" ? "conflict" : "inactive_link",
            }),
        ),
      ),
  };
}
