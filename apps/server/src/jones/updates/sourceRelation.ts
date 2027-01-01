// oxlint-disable effecttsgo/global-timers -- Promise-shared GitHub lookups need a wall-clock backoff and a timer that outlives any one request fiber; both are injectable for tests.
import {
  createGhJonesActionsTransport,
  JonesActionsClient,
  type JonesActionsTransport,
  type JonesSourceRelationKind,
} from "@t3tools/shared/jones/jonesActions";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { JonesChangeResult } from "@t3tools/contracts/jones/jonesUpdates";
import { makeChangeLookup } from "./changeLookup.ts";

const REPOSITORY = "Jones-Systems/Jones-Code";
const SHA = /^[a-f0-9]{40}$/;

export interface JonesSourceRelationResult {
  readonly repository: typeof REPOSITORY;
  readonly base: string;
  readonly head: string;
  readonly relation: JonesSourceRelationKind | "unknown";
  readonly observedAt: string;
}

/** Ancestry of a host's installed commit (`base`) against this laptop's (`head`). */
export class JonesSourceRelation extends Context.Service<
  JonesSourceRelation,
  {
    readonly changes: (ref: string) => Effect.Effect<JonesChangeResult>;
    /** Never fails: an unproven relation, including a timeout or missing gh, is "unknown". */
    readonly relation: (pair: {
      readonly base: string;
      readonly head: string;
    }) => Effect.Effect<JonesSourceRelationResult>;
  }
>()("t3/jones/updates/sourceRelation/JonesSourceRelation") {}

interface Observed {
  readonly relation: JonesSourceRelationKind;
  readonly observedAt: string;
}

/**
 * Two exact commits keep one ancestry, so proven relations are cached. Failures only back off
 * briefly; concurrent requests for one pair share one lookup, and distinct pairs are capped so a
 * caller cannot fan out GitHub processes.
 */
export function make(options: {
  readonly compare: (
    base: string,
    head: string,
    signal?: AbortSignal,
  ) => Promise<JonesSourceRelationKind>;
  readonly api?: JonesActionsTransport["api"];
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly failureBackoffMs?: number;
  readonly cacheLimit?: number;
  readonly concurrentLimit?: number;
}): JonesSourceRelation["Service"] {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  // Covers the gh transport's own 30 second bound, so a timed-out lookup is not re-spawned early.
  const failureBackoffMs = options.failureBackoffMs ?? 30_000;
  const cacheLimit = options.cacheLimit ?? 256;
  const concurrentLimit = options.concurrentLimit ?? 4;
  const proven = new Map<string, Observed>();
  const backoff = new Map<string, number>();
  const pending = new Map<string, Promise<Observed | undefined>>();
  // A caller can time out while its transport is still shutting down or ignoring cancellation.
  let activeCount = 0;

  const remember = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > cacheLimit) map.delete(map.keys().next().value as string);
  };

  const lookup = (key: string, base: string, head: string): Promise<Observed | undefined> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        controller.abort();
      }, timeoutMs);
      timer.unref?.();
    });
    activeCount++;
    const compared = Promise.resolve()
      .then(() => options.compare(base, head, controller.signal))
      .catch(() => undefined)
      .finally(() => {
        activeCount--;
      });
    // Only the winner updates the cache or backoff. A late comparison just frees its slot.
    const started = Promise.race([compared, timeout]).then((relation) => {
      clearTimeout(timer);
      if (pending.get(key) === started) pending.delete(key);
      if (relation === undefined) {
        remember(backoff, key, now() + failureBackoffMs);
        return undefined;
      }
      const observed = { relation, observedAt: DateTime.formatIso(DateTime.makeUnsafe(now())) };
      backoff.delete(key);
      remember(proven, key, observed);
      return observed;
    });
    pending.set(key, started);
    return started;
  };

  const observe = (base: string, head: string): Promise<Observed | undefined> => {
    const key = `${base}:${head}`;
    const cached = proven.get(key);
    if (cached !== undefined) {
      remember(proven, key, cached);
      return Promise.resolve(cached);
    }
    const shared = pending.get(key);
    if (shared !== undefined) return shared;
    const until = backoff.get(key);
    if (until !== undefined) {
      if (until > now()) return Promise.resolve(undefined);
      backoff.delete(key);
    }
    if (activeCount >= concurrentLimit) return Promise.resolve(undefined);
    return lookup(key, base, head);
  };

  const changes = makeChangeLookup(options.api ?? createGhJonesActionsTransport().api, now);
  return JonesSourceRelation.of({
    changes: Effect.fn("JonesSourceRelation.changes")((ref) => Effect.promise(() => changes(ref))),
    relation: Effect.fn("JonesSourceRelation.relation")(({ base, head }) =>
      Effect.promise(async (): Promise<JonesSourceRelationResult> => {
        const result = (observed: Observed | undefined): JonesSourceRelationResult => ({
          repository: REPOSITORY,
          base,
          head,
          relation: observed?.relation ?? "unknown",
          observedAt: observed?.observedAt ?? DateTime.formatIso(DateTime.makeUnsafe(now())),
        });
        if (!SHA.test(base) || !SHA.test(head)) return result(undefined);
        if (base === head)
          return result({
            relation: "identical",
            observedAt: DateTime.formatIso(DateTime.makeUnsafe(now())),
          });
        return result(await observe(base, head));
      }),
    ),
  });
}

export const layer = Layer.sync(JonesSourceRelation, () => {
  // Fixed repository and gh transport; the client spawns nothing until a lookup runs.
  const client = new JonesActionsClient();
  return make({ compare: (base, head, signal) => client.relation(base, head, signal) });
});
