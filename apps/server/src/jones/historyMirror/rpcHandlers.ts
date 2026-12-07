import {
  HistoryMirrorError,
  type HistoryMirrorSourceInput,
  type SetHistoryMirrorGrantInput,
  type SetHistoryMirrorRouteInput,
  type SetHistoryMirrorSubscriptionInput,
} from "@t3tools/contracts/jones/historyMirror";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeHistoryMirrorControl } from "./controlStore.ts";
import { HistoryMirror } from "./HistoryMirror.ts";

const unavailable = () => new HistoryMirrorError({ reason: "unavailable" });

// Reduced server fixtures can use the same RPC group without the history mirror layer.
export const historyMirrorRpcHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const control = makeHistoryMirrorControl(sql);
  const mirror = Option.getOrUndefined(yield* Effect.serviceOption(HistoryMirror));
  const withMirror = <A>(
    use: (service: HistoryMirror["Service"]) => Effect.Effect<A, HistoryMirrorError>,
  ) => (mirror === undefined ? Effect.fail(unavailable()) : use(mirror));
  return {
    "jones.historyMirror.listGrants": () =>
      control.listGrants().pipe(
        Effect.map((grants) => ({ grants })),
        Effect.mapError(unavailable),
      ),
    "jones.historyMirror.setGrant": (input: SetHistoryMirrorGrantInput) =>
      control.setGrant(input).pipe(
        Effect.mapError(unavailable),
        Effect.flatMap((grant) =>
          grant === null
            ? Effect.fail(new HistoryMirrorError({ reason: "inactive_link" }))
            : grant === "conflict"
              ? Effect.fail(new HistoryMirrorError({ reason: "conflict" }))
              : Effect.succeed(grant),
        ),
      ),
    "jones.historyMirror.listSubscriptions": () =>
      withMirror((service) =>
        service.listSubscriptions.pipe(Effect.map((subscriptions) => ({ subscriptions }))),
      ),
    "jones.historyMirror.setSubscription": (input: SetHistoryMirrorSubscriptionInput) =>
      withMirror((service) => service.setSubscription(input)),
    "jones.historyMirror.syncNow": ({ sourceEnvironmentId }: HistoryMirrorSourceInput) =>
      withMirror((service) => service.syncNow(sourceEnvironmentId)),
    "jones.historyMirror.purgeMirror": ({ sourceEnvironmentId }: HistoryMirrorSourceInput) =>
      withMirror((service) =>
        service.purge(sourceEnvironmentId, "purged").pipe(Effect.map((purged) => ({ purged }))),
      ),
    "jones.historyMirror.listRoutes": () =>
      withMirror((service) => service.listRoutes.pipe(Effect.map((routes) => ({ routes })))),
    "jones.historyMirror.setRoute": (input: SetHistoryMirrorRouteInput) =>
      withMirror((service) =>
        service
          .setRoute(input.sourceEnvironmentId, input.mirrorEnvironmentId, input.enabled ?? true)
          .pipe(Effect.map((route) => ({ route }))),
      ),
  };
});
