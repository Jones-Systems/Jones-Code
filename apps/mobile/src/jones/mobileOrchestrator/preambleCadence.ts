import type { OrchestratorPreamble } from "./draft";

export const FULL_PREAMBLE_REFRESH_INTERVAL = 25;

export interface CadenceRequest {
  readonly messageId: string;
  readonly id: string;
  readonly preamble: OrchestratorPreamble;
  readonly confirmed: boolean;
}

export interface CadenceAnchor {
  readonly anchorFullRequestId: string;
  readonly subsequentRequestIds: readonly string[];
}

function distinctRequests(requests: readonly CadenceRequest[]): CadenceRequest[] {
  const messageIds = new Set<string>();
  const requestIds = new Set<string>();
  return requests.filter(({ messageId, id }) => {
    if (messageIds.has(messageId) || requestIds.has(id)) return false;
    messageIds.add(messageId);
    requestIds.add(id);
    return true;
  });
}

function latestFull(requests: readonly CadenceRequest[]): CadenceAnchor | null {
  const index = requests.findLastIndex(({ preamble }) => preamble === "full");
  const full = requests[index];
  return full
    ? {
        anchorFullRequestId: full.id,
        subsequentRequestIds: requests.slice(index + 1).map(({ id }) => id),
      }
    : null;
}

function mergePagedHistory(
  anchor: CadenceAnchor,
  confirmed: readonly CadenceRequest[],
): CadenceAnchor | null {
  const first = confirmed[0];
  const known = anchor.subsequentRequestIds;
  const overlap = first ? known.indexOf(first.id) : -1;
  // A contiguous overlap proves the live window picks up where the anchor left off.
  if (overlap === -1 || !known.slice(overlap).every((id, index) => confirmed[index]?.id === id)) {
    return null;
  }
  return {
    anchorFullRequestId: anchor.anchorFullRequestId,
    subsequentRequestIds: [...new Set([...known, ...confirmed.map(({ id }) => id)])],
  };
}

export function resolvePreambleCadence(input: {
  /** Same-dispatcher requests in order, with the durable outbox after server history. */
  readonly requests: readonly CadenceRequest[];
  readonly history: "complete" | "paged" | "unavailable";
  readonly anchor: CadenceAnchor | null;
  readonly invalidRequestIds?: ReadonlySet<string>;
}): { readonly preamble: OrchestratorPreamble; readonly anchor: CadenceAnchor | null } {
  const requests = distinctRequests(input.requests);
  const confirmed = distinctRequests(input.requests.filter((request) => request.confirmed));
  const saved =
    input.anchor && !input.invalidRequestIds?.has(input.anchor.anchorFullRequestId)
      ? input.anchor
      : null;
  // Queue admission is provisional. Persist only history that can no longer fail before start.
  const observedAnchor = latestFull(confirmed);
  const pagedAnchor =
    saved && input.history === "paged" ? mergePagedHistory(saved, confirmed) : null;
  const anchor = observedAnchor ?? pagedAnchor ?? (input.history === "complete" ? null : saved);
  const active =
    latestFull(requests) ??
    (pagedAnchor
      ? {
          ...pagedAnchor,
          subsequentRequestIds: [
            ...new Set([...pagedAnchor.subsequentRequestIds, ...requests.map(({ id }) => id)]),
          ],
        }
      : null);
  return {
    preamble:
      active && active.subsequentRequestIds.length < FULL_PREAMBLE_REFRESH_INTERVAL - 1
        ? "short"
        : "full",
    anchor:
      anchor && anchor.subsequentRequestIds.length > FULL_PREAMBLE_REFRESH_INTERVAL
        ? {
            ...anchor,
            subsequentRequestIds: anchor.subsequentRequestIds.slice(
              0,
              FULL_PREAMBLE_REFRESH_INTERVAL,
            ),
          }
        : anchor,
  };
}
