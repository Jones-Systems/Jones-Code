import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { peerEnvironmentLinksTable } from "../peerPersistence/table.ts";
import * as InFlight from "./InFlight.ts";

// One listing budget from the start of the probe. Cache hits never move the deadline.
const listingBudget = Duration.seconds(3);
// A silent winner still leaves most of the listing budget for the other routes.
const fallbackDelay = Duration.millis(250);
// Keep a periodic last-reached checkpoint for display and mirror ticket refresh.
const checkpointMs = 60_000;

interface Answer {
  readonly origin: string;
  readonly peer: ExecutionEnvironmentDescriptor;
}

interface Routes {
  readonly generation: string;
  readonly urls: readonly string[];
  readonly key: string;
  preferred?: string;
  listedAt?: number;
}

export const make = Effect.fn("PeerStatus.make")(function* (
  answersAs: (
    url: string,
    id: EnvironmentId,
    retryDelay?: Duration.Duration,
  ) => Effect.Effect<Option.Option<Answer>>,
  onReachable: (id: EnvironmentId) => Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const listings = yield* InFlight.make<Option.Option<string>, never>({ cancelWhenUnused: true });
  const routes = new Map<EnvironmentId, Routes>();
  const successes = new Map<EnvironmentId, { generation: string; at: number }>();
  let serial = 0;

  const forget = (id: EnvironmentId, generation: string) => {
    if (routes.get(id)?.generation === generation) routes.delete(id);
    if (successes.get(id)?.generation === generation) successes.delete(id);
  };

  const linked = (id: EnvironmentId, generation: string, at: DateTime.Utc) => {
    successes.set(id, { generation, at: DateTime.toEpochMillis(at) });
  };

  const routesFor = ({ environmentId, urls }: PeerLink, generation: string) => {
    const current = routes.get(environmentId);
    if (
      current?.generation === generation &&
      current.urls.length === urls.length &&
      current.urls.every((url, index) => urls[index] === url)
    )
      return current;
    const next: Routes = { generation, urls, key: String(++serial) };
    routes.set(environmentId, next);
    return next;
  };

  // The preference changes only the order. Every candidate still passes origin and identity checks.
  const probe = Effect.fn("PeerStatus.probe")(function* (
    id: EnvironmentId,
    state: Routes,
    retryDelay?: Duration.Duration,
  ) {
    if (state.urls.length === 0) return Option.none<Answer & { url: string }>();
    const check = (url: string) =>
      answersAs(url, id, retryDelay).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.map((answer) => ({ ...answer, url })),
      );
    const preferred = state.preferred;
    if (state.urls.length === 1) return yield* check(state.urls[0]!).pipe(Effect.option);
    if (preferred === undefined) {
      return yield* Effect.raceAll(state.urls.map(check)).pipe(Effect.option);
    }
    const others = state.urls.filter((url) => url !== preferred);
    if (others.length === 0) return yield* check(preferred).pipe(Effect.option);
    const failed = yield* Deferred.make<void>();
    return yield* Effect.race(
      check(preferred).pipe(Effect.tapError(() => Deferred.succeed(failed, undefined))),
      Deferred.await(failed).pipe(
        Effect.timeoutOption(fallbackDelay),
        Effect.andThen(Effect.raceAll(others.map(check))),
      ),
    ).pipe(Effect.option);
  });

  const resolve = Effect.fn("PeerStatus.resolve")(function* (link: PeerLink, generation: string) {
    const state = routesFor(link, generation);
    const answer = yield* probe(link.environmentId, state);
    if (Option.isNone(answer)) forget(link.environmentId, generation);
    else state.preferred = answer.value.url;
    return answer;
  });

  // Only a successful listing may skip a probe. Read metadata from the current row on every hit.
  const list = Effect.fn("PeerStatus.list")(function* (
    link: PeerLink,
    generation: string,
    retryDelay?: Duration.Duration,
  ) {
    const state = routesFor(link, generation);
    const now = yield* Clock.currentTimeMillis;
    if (
      state.listedAt !== undefined &&
      now >= state.listedAt &&
      now - state.listedAt < Duration.toMillis(listingBudget)
    )
      return Option.some(link.label);
    return yield* listings.run(
      state.key,
      Effect.gen(function* () {
        const result = yield* probe(link.environmentId, state, retryDelay).pipe(
          Effect.timeoutOption(listingBudget),
        );
        const answer = Option.flatten(result);
        // A later failure or generation change discards a pending result as well.
        if (routes.get(link.environmentId) !== state) return Option.none<string>();
        if (Option.isNone(answer)) {
          delete state.preferred;
          delete state.listedAt;
          return Option.none<string>();
        }
        state.preferred = answer.value.url;
        state.listedAt = now;
        return Option.some(answer.value.peer.label);
      }),
    );
  });

  const recordOutcome = Effect.fn("PeerStatus.recordOutcome")(
    function* (
      id: EnvironmentId,
      generation: string,
      { error }: { readonly error: string | null },
    ) {
      if (error !== null) {
        forget(id, generation);
        yield* sql`
          UPDATE ${sql(peerEnvironmentLinksTable)} SET last_error = ${error}
          WHERE environment_id = ${id} AND secret_name = ${generation} AND last_error IS NOT ${error}
        `.pipe(
          // A success may have committed while this update waited for the writer.
          Effect.ensuring(Effect.sync(() => forget(id, generation))),
        );
        return;
      }
      const now = yield* DateTime.now;
      const at = DateTime.toEpochMillis(now);
      const prior = successes.get(id);
      // Never use or remember an uncommitted checkpoint in the fast path.
      const inTransaction = Option.isSome(yield* Effect.serviceOption(sql.transactionService));
      if (
        !inTransaction &&
        prior?.generation === generation &&
        at >= prior.at &&
        at - prior.at < checkpointMs
      )
        return;

      // SQL arbitrates concurrent successes and stale generations. Only the changed row wakes the mirror.
      const rows = yield* sql`
        UPDATE ${sql(peerEnvironmentLinksTable)}
        SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
        WHERE environment_id = ${id} AND secret_name = ${generation}
          AND (last_error IS NOT NULL OR last_reached_at IS NULL
            OR last_reached_at <= ${DateTime.formatIso(DateTime.subtract(now, { milliseconds: checkpointMs }))})
        RETURNING environment_id
      `;
      if (rows.length === 0) return;
      if (!inTransaction) linked(id, generation, now);
      yield* onReachable(id);
    },
    Effect.ignoreCause({ log: true }),
  );

  return { list, resolve, forget, linked, recordOutcome };
});
