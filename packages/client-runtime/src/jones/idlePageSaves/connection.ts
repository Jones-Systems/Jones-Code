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
  /** Whether the saver still wants a page. One can stop qualifying while it waits its turn. */
  readonly wants: (ref: ScopedThreadRef) => boolean;
  /** Hands back the skipped pages, once each, when the connection allows them. Returns the stop. */
  readonly onRetry: (
    retry: (refs: ReadonlyArray<ScopedThreadRef>) => void,
    wants?: (ref: ScopedThreadRef) => boolean,
  ) => () => void;
}

/** One client's connection and the pages it still owes. They last as long as the app runs. */
export function createPageSaveConnection(cost: ConnectionCost): PageSaveConnection {
  const allowsBackgroundSaves = () => cost.allowsBackgroundSaves().catch(() => false);
  const skipped = new Map<string, ScopedThreadRef>();
  const wantsAll = () => true;
  let retry: ((refs: ReadonlyArray<ScopedThreadRef>) => void) | null = null;
  let wanted: (ref: ScopedThreadRef) => boolean = wantsAll;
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
    wants: (ref) => wanted(ref),
    onRetry: (listener, wants = wantsAll) => {
      retry = listener;
      wanted = wants;
      const stop = cost.onChange(retrySkipped);
      return () => {
        stop();
        retry = null;
        wanted = wantsAll;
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
 * Runs before each page request leaves, after authorization and on every attempt. Only a background
 * save sets it; an opened thread loads on any connection.
 */
export class BeforePageRequest extends Context.Reference<Effect.Effect<void>>(
  "@t3tools/client-runtime/jones/idlePageSaves/BeforePageRequest",
  { defaultValue: () => Effect.void },
) {}

/**
 * Runs a background download only while the page is wanted and the connection allows it. It checks
 * when the save's turn comes, which can be minutes after it was queued, and again before each
 * request: Android reports a network change about 250 ms late. A reported change interrupts the
 * download. A page the connection refused is kept for a retry.
 */
export const downloadWhileAllowed = Effect.fn("jones.idlePageSaves.downloadWhileAllowed")(
  function* <A, E, R>(ref: ScopedThreadRef, download: Effect.Effect<A, E, R>) {
    const connection = yield* PageSaveConnections;
    const mayDownload = Effect.promise(connection.allowsBackgroundSaves).pipe(
      Effect.map((allowed) => allowed && connection.wants(ref)),
    );
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const refused = Deferred.makeUnsafe<Option.Option<A>>();
        const refuse = () => Deferred.doneUnsafe(refused, Effect.succeedNone);
        const stop = connection.onChange((allowed) => {
          if (!allowed) refuse();
        });
        return { refused, refuse, stop };
      }),
      ({ refused, refuse }) => {
        // Ends the race below, which interrupts the request before it is sent.
        const refuseRequest = Effect.sync(refuse).pipe(Effect.andThen(Effect.never));
        const beforeRequest = mayDownload.pipe(
          Effect.flatMap((may) => (may ? Effect.void : refuseRequest)),
        );
        return beforeRequest.pipe(
          Effect.andThen(Effect.asSome(download)),
          Effect.provideService(BeforePageRequest, beforeRequest),
          Effect.raceFirst(Deferred.await(refused)),
        );
      },
      ({ stop }) => Effect.sync(stop),
    );
    if (Option.isNone(result) && connection.wants(ref)) connection.skip(ref);
    return result;
  },
);
