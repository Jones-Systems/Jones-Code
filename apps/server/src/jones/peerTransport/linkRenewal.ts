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
