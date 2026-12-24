import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { threadKey } from "../../state/entities.ts";

/** What one client can tell about its connection. */
export interface ConnectionCost {
  /** Whether a download nobody asked for may run now. A failed read counts as no. */
  readonly allowsBackgroundSaves: () => Promise<boolean>;
  /** Calls `listener` whenever the answer may have changed. Returns the stop. */
  readonly onChange: (listener: (allowed: boolean) => void) => () => void;
}

export interface PageSaveConnection extends ConnectionCost {
  /** Remembers a page the connection kept from being saved. */
  readonly skip: (ref: ScopedThreadRef) => void;
  /** Hands back the skipped pages, once each, when the connection allows them. Returns the stop. */
  readonly onRetry: (retry: (refs: ReadonlyArray<ScopedThreadRef>) => void) => () => void;
}

/** One client's connection and the pages it still owes. They last as long as the app runs. */
export function createPageSaveConnection(cost: ConnectionCost): PageSaveConnection {
  const allowsBackgroundSaves = () => cost.allowsBackgroundSaves().catch(() => false);
  const skipped = new Map<string, ScopedThreadRef>();
  let retry: ((refs: ReadonlyArray<ScopedThreadRef>) => void) | null = null;
  const retrySkipped = (allowed: boolean) => {
    if (!allowed || retry === null || skipped.size === 0) return;
    const refs = Array.from(skipped.values());
    skipped.clear();
    retry(refs);
  };
  return {
    allowsBackgroundSaves,
    onChange: cost.onChange,
    skip: (ref) => {
      skipped.set(threadKey(ref), ref);
      // The connection can improve between the refusal and this call.
      void allowsBackgroundSaves().then(retrySkipped);
    },
    onRetry: (listener) => {
      retry = listener;
      const stop = cost.onChange(retrySkipped);
      return () => {
        stop();
        retry = null;
      };
    },
  };
}

/** The connection background page saves check. A client that provides none always saves. */
export class PageSaveConnections extends Context.Reference<PageSaveConnection>(
  "@t3tools/client-runtime/jones/idlePageSaves/PageSaveConnections",
  {
    defaultValue: () =>
      createPageSaveConnection({
        allowsBackgroundSaves: () => Promise.resolve(true),
        onChange: () => () => {},
      }),
  },
) {}

/**
 * Runs a background download only while the connection allows it. The check happens here, right
 * before the download, because a save can wait minutes for its turn or for a session. A connection
 * that becomes metered interrupts the download. Either way the page is kept for a retry.
 */
export const downloadWhileAllowed = Effect.fn("jones.idlePageSaves.downloadWhileAllowed")(
  function* <A, E, R>(ref: ScopedThreadRef, download: Effect.Effect<A, E, R>) {
    const connection = yield* PageSaveConnections;
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const becameMetered = Deferred.makeUnsafe<Option.Option<A>>();
        const stop = connection.onChange((allowed) => {
          if (!allowed) Deferred.doneUnsafe(becameMetered, Effect.succeedNone);
        });
        return { becameMetered, stop };
      }),
      ({ becameMetered }) =>
        Effect.promise(connection.allowsBackgroundSaves).pipe(
          Effect.flatMap((allowed) => (allowed ? Effect.asSome(download) : Effect.succeedNone)),
          Effect.raceFirst(Deferred.await(becameMetered)),
        ),
      ({ stop }) => Effect.sync(stop),
    );
    if (Option.isNone(result)) connection.skip(ref);
    return result;
  },
);
