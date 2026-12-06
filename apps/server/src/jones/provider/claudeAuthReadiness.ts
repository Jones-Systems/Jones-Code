import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** Set only for an explicit credential reload, such as Settings Refresh after signing in again. */
export const RetryProviderAuthOnRefresh = Context.Reference<boolean>(
  "jones/provider/RetryProviderAuthOnRefresh",
  { defaultValue: () => false },
);

/**
 * A Claude instance's readiness comes from its initialization probe, which sees that credentials
 * exist but cannot tell that the API has stopped accepting them. A turn that ends on a definitive
 * authentication failure is evidence of that, so it overrides the probe's `ready` until a turn
 * verifies the credentials or a probe observes a sign-in change or explicit retry.
 */
export interface ClaudeAuthFailureEvidence {
  /** The sign-in guidance the failed turn already showed. */
  readonly message: string;
  readonly observedAt: string;
  /** The account the first probe after the failure saw; a different account is a fresh login. */
  readonly accountKey: string | undefined;
}

export type ClaudeTurnAuthOutcome =
  | { readonly _tag: "failed"; readonly message: string }
  | { readonly _tag: "verified" };

/**
 * Whether a finished turn proves anything about the credentials. Only a login-fixable failure does:
 * 403 (access, not login), 429 and 529 (capacity), other API statuses and ordinary turn errors
 * leave readiness alone. A turn that completes with a real model answer proves them good.
 */
export function classifyClaudeTurnAuthOutcome(input: {
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  /** The sign-in guidance, when the CLI labelled an assistant message `authentication_failed`. */
  readonly authenticationFailureMessage: string | undefined;
  /** The class of the failure the turn ended with; undefined when it ended without one. */
  readonly failureClass: string | undefined;
  readonly apiErrorStatus: number | null | undefined;
  /** A real (non-synthetic) model produced the turn's root output. */
  readonly modelResponded: boolean;
}): ClaudeTurnAuthOutcome | undefined {
  if (input.status === "failed") {
    return input.authenticationFailureMessage !== undefined &&
      input.failureClass === "provider_error" &&
      (input.apiErrorStatus === undefined ||
        input.apiErrorStatus === null ||
        input.apiErrorStatus === 401)
      ? { _tag: "failed", message: input.authenticationFailureMessage }
      : undefined;
  }
  return input.status === "completed" &&
    input.failureClass === undefined &&
    input.authenticationFailureMessage === undefined &&
    input.modelResponded
    ? { _tag: "verified" }
    : undefined;
}

/** What one initialization probe reports about the account behind the instance. */
export interface ClaudeAuthProbeObservation {
  /** The probe itself reports no credential, so there is nothing stale left to override. */
  readonly signedOut: boolean;
  readonly email?: string | undefined;
  readonly organization?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly tokenSource?: string | undefined;
  readonly apiKeySource?: string | undefined;
  readonly apiProvider?: string | undefined;
}

const accountKey = (probe: ClaudeAuthProbeObservation): string =>
  JSON.stringify([
    probe.email?.toLowerCase(),
    probe.organization,
    probe.subscriptionType,
    probe.tokenSource,
    probe.apiKeySource,
    probe.apiProvider,
  ]);

export interface ClaudeAuthReadiness {
  /** Called as a turn ends; a failure invalidates readiness and a verified turn restores it. */
  readonly report: (outcome: ClaudeTurnAuthOutcome) => Effect.Effect<void>;
  /**
   * The failure that still applies to the instance this probe describes, if any. A probe that finds
   * the account signed out or changed ends the evidence: the credentials it described are gone.
   */
  readonly activeFailure: (
    probe: ClaudeAuthProbeObservation,
  ) => Effect.Effect<ClaudeAuthFailureEvidence | undefined>;
  /** Capture the failure before I/O so an explicit retry can clear it with a fresh observation. */
  readonly prepareProbe: Effect.Effect<{
    readonly needsFreshCapabilities: boolean;
    readonly activeFailure: ClaudeAuthReadiness["activeFailure"];
  }>;
}

/**
 * `recheck` reprobes the instance and republishes its snapshot. It runs in the background of the
 * report, so a turn that just failed is never held for a CLI probe.
 */
export const makeClaudeAuthReadiness = Effect.fn("ClaudeAuthReadiness.make")(function* (input: {
  readonly recheck: Effect.Effect<void>;
}) {
  const evidence = yield* Ref.make<ClaudeAuthFailureEvidence | undefined>(undefined);
  const scope = yield* Effect.scope;
  const recheckInBackground = input.recheck.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Claude readiness recheck after an authentication change failed.", {
        cause,
      }),
    ),
    Effect.forkIn(scope),
    Effect.asVoid,
  );

  const report: ClaudeAuthReadiness["report"] = Effect.fn("ClaudeAuthReadiness.report")(
    function* (outcome) {
      if (outcome._tag === "verified") {
        // Nothing changed for an instance that never failed, so a healthy turn costs no probe.
        if ((yield* Ref.getAndSet(evidence, undefined)) !== undefined) yield* recheckInBackground;
        return;
      }
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const first = yield* Ref.modify(evidence, (current) =>
        current === undefined
          ? ([true, { message: outcome.message, observedAt, accountKey: undefined }] as const)
          : // A repeat failure supersedes the evidence an in-flight sign-in retry may clear.
            ([false, { ...current }] as const),
      );
      // The next failed turn of an instance already known to be failing adds nothing to recheck.
      if (first) yield* recheckInBackground;
    },
  );

  const resolveActiveFailure = (
    probe: ClaudeAuthProbeObservation,
    retriedEvidence?: ClaudeAuthFailureEvidence,
  ) =>
    Ref.modify(evidence, (current) => {
      if (current === undefined) return [undefined, current] as const;
      if (probe.signedOut || current === retriedEvidence) return [undefined, undefined] as const;
      const key = accountKey(probe);
      if (current.accountKey === undefined) {
        const recorded = { ...current, accountKey: key };
        return [recorded, recorded] as const;
      }
      return current.accountKey === key
        ? ([current, current] as const)
        : ([undefined, undefined] as const);
    });

  const prepareProbe = Effect.gen(function* () {
    const retryAuth = yield* RetryProviderAuthOnRefresh;
    const retriedEvidence = retryAuth ? yield* Ref.get(evidence) : undefined;
    return {
      needsFreshCapabilities: retriedEvidence !== undefined,
      // Only a completed probe may clear the failure, and only the failure this retry started with.
      activeFailure: (probe: ClaudeAuthProbeObservation) =>
        resolveActiveFailure(probe, retriedEvidence),
    };
  });

  return {
    report,
    activeFailure: (probe) => resolveActiveFailure(probe),
    prepareProbe,
  } satisfies ClaudeAuthReadiness;
});
