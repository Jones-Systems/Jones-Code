import * as Cause from "effect/Cause";

/**
 * A refused repository (not found, forbidden, or credential rejected) is held back for a growing
 * window and a rate-limited one until its reset, so turn-end events stop spending host quota.
 * Other failures still retry on the next event. In memory: a restart starts every repository fresh.
 */
const UNAVAILABLE_BASE_MS = 5 * 60_000;
const UNAVAILABLE_MAX_MS = 6 * 60 * 60_000;
/** Used only when a rate-limit failure carries no reset time. */
const RATE_LIMIT_FALLBACK_BASE_MS = 60_000;
const RATE_LIMIT_FALLBACK_MAX_MS = 60 * 60_000;
const ENTRY_CAPACITY = 1_024;
const CAUSE_DEPTH = 6;

export type BranchLookupFailure =
  | { readonly kind: "unavailable"; readonly reason: "not-found" | "forbidden" | "unauthenticated" }
  | { readonly kind: "rate-limited"; readonly retryAt: number | undefined }
  | { readonly kind: "transient" };

const UNAVAILABLE_REASONS = new Set(["not-found", "forbidden", "unauthenticated"]);

// Host wording for a repository the credential cannot see or is not allowed to use. Matched
// only when a failure carries no structured reason.
const NOT_FOUND_TEXT =
  /\bHTTP 404\b|\b404 Not Found\b|Could not resolve to a Repository|\brepository not found\b/i;
const FORBIDDEN_TEXT =
  /\bHTTP 403\b|\b403 Forbidden\b|Resource not accessible by|forbids access via a fine-grained|\bSAML enforcement\b/i;
const UNAUTHENTICATED_TEXT = /\bHTTP 401\b|\bBad credentials\b|\brequires authentication\b/i;
const RATE_LIMIT_TEXT = /\brate limit(?:ed)?\b|\bsecondary rate\b/i;

function stringField(value: object, field: string): string | undefined {
  const read = (value as Record<string, unknown>)[field];
  return typeof read === "string" ? read : undefined;
}

/** The failure and the errors it wraps, outermost first. */
function errorChain(cause: Cause.Cause<unknown>): ReadonlyArray<object> {
  const chain: Array<object> = [];
  const failures = cause.reasons.flatMap((reason) =>
    Cause.isFailReason(reason) ? [reason.error] : Cause.isDieReason(reason) ? [reason.defect] : [],
  );
  for (const failure of failures) {
    let current: unknown = failure;
    for (let depth = 0; depth < CAUSE_DEPTH; depth++) {
      if (typeof current !== "object" || current === null || chain.includes(current)) break;
      chain.push(current);
      current = (current as { readonly cause?: unknown }).cause;
    }
  }
  return chain;
}

/** Sorts a branch lookup failure by what retrying it on the next event would achieve. */
export function classifyBranchLookupFailure(cause: Cause.Cause<unknown>): BranchLookupFailure {
  if (Cause.hasInterruptsOnly(cause)) return { kind: "transient" };
  const chain = errorChain(cause);
  for (const error of chain) {
    const retryAt = (error as { readonly retryAt?: unknown }).retryAt;
    if (
      stringField(error, "_tag") === "SourceControlRateLimitPausedError" ||
      stringField(error, "reason") === "rate-limited" ||
      (typeof retryAt === "number" && Number.isFinite(retryAt))
    ) {
      return {
        kind: "rate-limited",
        retryAt: typeof retryAt === "number" && Number.isFinite(retryAt) ? retryAt : undefined,
      };
    }
    const reason = stringField(error, "reason");
    if (reason !== undefined && UNAVAILABLE_REASONS.has(reason)) {
      return {
        kind: "unavailable",
        reason: reason as "not-found" | "forbidden" | "unauthenticated",
      };
    }
  }
  for (const error of chain) {
    const text = [stringField(error, "detail"), stringField(error, "message")]
      .filter((part) => part !== undefined)
      .join("\n");
    if (text.length === 0) continue;
    if (RATE_LIMIT_TEXT.test(text)) return { kind: "rate-limited", retryAt: undefined };
    if (NOT_FOUND_TEXT.test(text)) return { kind: "unavailable", reason: "not-found" };
    if (FORBIDDEN_TEXT.test(text)) return { kind: "unavailable", reason: "forbidden" };
    if (UNAUTHENTICATED_TEXT.test(text)) return { kind: "unavailable", reason: "unauthenticated" };
  }
  return { kind: "transient" };
}

interface Entry {
  readonly until: number;
  readonly streak: number;
  readonly kind: "unavailable" | "rate-limited";
}

/**
 * Identifies a backoff entry by repository and the credential that was refused, never the
 * credential's secret. An empty credential scope means the caller could not observe which
 * credential the host used.
 */
export function branchLookupBackoffKey(repository: string, credentialScope: string): string {
  return JSON.stringify([repository.toLowerCase(), credentialScope]);
}

export function makeBranchLookupBackoff() {
  const entries = new Map<string, Entry>();
  return {
    /** When the repository may be asked again, if it is held back now. */
    heldUntil(key: string, now: number): number | undefined {
      const entry = entries.get(key);
      return entry !== undefined && entry.until > now ? entry.until : undefined;
    },
    /**
     * Records a failed lookup. Returns the window it opened, with `report` set for the first
     * failure of a window only, or undefined when the failure keeps retrying on the next event.
     */
    failed(
      key: string,
      failure: BranchLookupFailure,
      now: number,
    ): { readonly until: number; readonly report: boolean } | undefined {
      if (failure.kind === "transient") return undefined;
      const previous = entries.get(key);
      // A lookup that started before another one opened this window reports nothing new.
      if (previous !== undefined && previous.until > now) {
        return { until: previous.until, report: false };
      }
      const streak = previous?.kind === failure.kind ? previous.streak + 1 : 1;
      const until =
        failure.kind === "rate-limited" && failure.retryAt !== undefined && failure.retryAt > now
          ? failure.retryAt
          : now +
            (failure.kind === "unavailable"
              ? Math.min(UNAVAILABLE_BASE_MS * 2 ** (streak - 1), UNAVAILABLE_MAX_MS)
              : Math.min(
                  RATE_LIMIT_FALLBACK_BASE_MS * 2 ** (streak - 1),
                  RATE_LIMIT_FALLBACK_MAX_MS,
                ));
      entries.delete(key);
      if (entries.size >= ENTRY_CAPACITY) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { until, streak, kind: failure.kind });
      return { until, report: true };
    },
    /** A lookup that reached the host ends any backoff for its repository. */
    succeeded(key: string): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}

export type BranchLookupBackoff = ReturnType<typeof makeBranchLookupBackoff>;
