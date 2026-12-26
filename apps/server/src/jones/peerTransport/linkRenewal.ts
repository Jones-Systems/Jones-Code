import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { PeerLinks, ResolvedPeerLink } from "../../peer/PeerLinks.ts";

/**
 * Keeps the later end a linked environment's answer gives the link: using a link renews it
 * there, and it says on every answer when the link now ends (`LINK_EXPIRES_AT_HEADER`). An older
 * environment sends no end, and one that cannot be read or is no later than the stored end
 * changes nothing.
 */
export const recordLinkRenewal = (
  links: Pick<PeerLinks["Service"], "recordExpiry">,
  { link, generation }: Pick<ResolvedPeerLink, "link" | "generation">,
  linkExpiresAt: string | undefined,
): Effect.Effect<void> =>
  Option.fromNullishOr(linkExpiresAt).pipe(
    Option.flatMap(DateTime.make),
    // Most answers repeat the stored end; those need no write.
    Option.filter((expiresAt) => DateTime.isGreaterThan(expiresAt, link.expiresAt)),
    Option.match({
      onNone: () => Effect.void,
      onSome: (expiresAt) => links.recordExpiry(link.environmentId, generation, expiresAt),
    }),
  );

/** A link lasts 30 days from its last use there, and a use can be up to a day short of renewing it. */
const KEPT_AFTER_USE = { days: 29 } as const;

/**
 * When a link ends, from what is stored here. Versions before `recordLinkRenewal` kept the end the
 * link was made with, so their stored end can pass while the linked environment still accepts the
 * link. The last use says it does: linking again would only cut off work in flight.
 */
export const linkEnd = (stored: {
  readonly expires_at: string;
  readonly last_reached_at: string | null;
}): DateTime.Utc => {
  const expiresAt = DateTime.makeUnsafe(stored.expires_at);
  if (stored.last_reached_at === null) return expiresAt;
  return DateTime.max(
    expiresAt,
    DateTime.add(DateTime.makeUnsafe(stored.last_reached_at), KEPT_AFTER_USE),
  );
};
