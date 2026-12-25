/**
 * Uses a banked reset, which can't be undone. Each one is saved before the provider is asked for it.
 * While nobody knows whether it was used, later requests ask about that same one, until the provider
 * says that it was used or the person starts a new one. Refusals and elapsed time don't end it.
 */
import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCredits,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/** How long an unconfirmed reset, or one that was just used, holds back another. */
const WINDOW_MS = 10 * 60_000;

/** The latest reset of one kind, as saved on disk. */
const SavedReset = Schema.Struct({
  kind: Schema.String,
  requestId: Schema.String,
  grantId: Schema.String,
  label: Schema.String,
  /** How many of these were left before the provider was asked. */
  left: Schema.Number,
  startedAt: Schema.Number,
  /** Missing while the reset may or may not have gone through. */
  wentThroughAt: Schema.optional(Schema.Number),
  /** A later request was told that it went through. The first answer may never have arrived. */
  told: Schema.optional(Schema.Boolean),
});
type SavedReset = typeof SavedReset.Type;
const SavedResets = Schema.fromJsonString(Schema.Array(SavedReset));
const decodeSaved = Schema.decodeEffect(SavedResets);
const encodeSaved = Schema.encodeEffect(SavedResets);

const isUnconfirmed = (reset: SavedReset) => reset.wentThroughAt === undefined;

/** Picked in place of a reset, this gives up on one unconfirmed request and no other. */
const START_NEW = "after:";
const startNewId = ({ requestId }: SavedReset) => `${START_NEW}${requestId}`;
const START_NEW_LABEL = "I checked, start a new one";

export class ResetRefused extends Schema.TaggedError<ResetRefused>()("ResetRefused", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
export const refuse = (detail: string, cause?: unknown) =>
  new ResetRefused({ detail, ...(cause === undefined ? {} : { cause }) });
const isResetRefused = Schema.is(ResetRefused);

/** The signed-in account, read once so that its record and its reset are for the same one. */
export interface ResetAccount {
  /** Names the account's record. */
  readonly key: string;
  /** The account's resets, or undefined when the limits on screen are someone else's. */
  readonly resetsFor: (shown: ServerProvider) => AccountResets | undefined;
}

export interface AccountResets {
  /** The kind of every reset here, when there is just one and requests needn't name it. */
  readonly onlyKind?: string;
  /** The one to use when the person picked none. */
  readonly next: string | undefined;
  /** Every reset that can be used now. */
  readonly list: Effect.Effect<
    ReadonlyArray<{
      readonly id: string;
      /** The screen has one button for each kind. */
      readonly kind: string;
      readonly label: string;
      readonly left: number;
    }>,
    ResetRefused
  >;
  /** Fails with ResetRefused only when this request can't have used one. */
  readonly use: (reset: {
    readonly id: string;
    /** The provider counts a repeated one once. */
    readonly requestId: string;
    readonly isRetry: boolean;
  }) => Effect.Effect<ProviderConsumeResetCreditOutcome, ResetRefused | { readonly _tag: string }>;
}

interface ResetOwner<Account> {
  readonly provider: "Claude" | "Codex";
  readonly stateDir: string;
  readonly account: Effect.Effect<Account, ResetRefused, Scope.Scope>;
}

export interface ResetRequest extends ResetOwner<ResetAccount> {
  readonly usageAccess: Effect.Effect<boolean>;
  /** The reset the person picked. Without one, the next reset their screen shows. */
  readonly requested: string | undefined;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /** Reads the limits again; false when they still show what they were before a reset. */
  readonly refresh: (outcome: ProviderConsumeResetCreditOutcome) => Effect.Effect<boolean>;
}

interface Answer {
  readonly requested: string | undefined;
  readonly grantId: string | undefined;
  readonly outcome: ProviderConsumeResetCreditOutcome;
}
interface Use {
  readonly answer: Deferred.Deferred<Exit.Exit<Answer, Failure>>;
  /** Its place among the uses that ended; Infinity while it runs. */
  endedAt: number;
}
type Failure = ResetRefused | PlatformError.PlatformError;
type Services = FileSystem.FileSystem | Path.Path;
type Records = Effect.Success<ReturnType<typeof openRecords>>;

export interface ResetClaims {
  readonly use: (
    request: ResetRequest,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, Failure, Services>;
  /** The resets to show. The person can ask about an unconfirmed one again, or give up on it. */
  readonly show: (
    owner: ResetOwner<Pick<ResetAccount, "key">>,
    credits: ServerProviderResetCredits | undefined,
  ) => Effect.Effect<ServerProviderResetCredits | undefined, never, Services>;
}

const currentTime = Effect.map(DateTime.now, DateTime.toEpochMillis);

const requireUsageAccess = Effect.fnUntraced(function* (request: ResetRequest) {
  if (!(yield* request.usageAccess)) {
    return yield* refuse(
      `Usage access is off for this ${request.provider} account, so nothing was used now.`,
    );
  }
});

const recordsFile = Effect.fnUntraced(function* (
  { provider, stateDir }: Pick<ResetRequest, "provider" | "stateDir">,
  { key }: Pick<ResetAccount, "key">,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, `${provider.toLowerCase()}-resets`, `${key}.json`);
});

/** An account's saved resets: the latest of each kind. */
const openRecords = Effect.fnUntraced(function* (provider: ResetRequest["provider"], file: string) {
  const fs = yield* FileSystem.FileSystem;
  let resets = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeSaved),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed<ReadonlyArray<SavedReset>>([]),
    ),
    Effect.mapError((cause) =>
      refuse(
        `The record of your resets can't be read, so nothing was used now. Check your limits in ${provider} to see whether the last one went through, then delete this file to use resets here again: ${file}`,
        cause,
      ),
    ),
  );
  const write = (next: ReadonlyArray<SavedReset>) =>
    encodeSaved(next).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.tap(() =>
        Effect.sync(() => {
          resets = next;
        }),
      ),
    );
  const others = ({ kind }: SavedReset) => resets.filter((saved) => saved.kind !== kind);
  return {
    all: () => resets,
    save: (reset: SavedReset) => write([...others(reset), reset]),
    forget: (reset: SavedReset) => write(others(reset)),
  };
});

const showUnconfirmed = (
  provider: ResetRequest["provider"],
  credits: ServerProviderResetCredits | undefined,
  saved: ReadonlyArray<SavedReset>,
): ServerProviderResetCredits | undefined => {
  const unconfirmed = saved.filter(isUnconfirmed);
  if (unconfirmed.length === 0) return credits;
  const offered = credits?.options ?? [];
  const optionFor = ({ label }: SavedReset) => {
    if (credits?.options) return offered.find((option) => option.label === label);
    // Without options, every reset is of the same kind.
    if (!credits?.availableCount) return undefined;
    const { availableCount, nextExpiresAt } = credits;
    return { availableCount, ...(nextExpiresAt ? { expiresAt: nextExpiresAt } : {}) };
  };
  return {
    availableCount: 0,
    ...credits,
    unconfirmed: true,
    options: [
      ...unconfirmed.flatMap((reset) => {
        const option = optionFor(reset);
        const askAgain = {
          availableCount: 0,
          ...option,
          creditId: reset.grantId,
          label: `${reset.label} (not confirmed)`,
          description: `Asks ${provider} about the one you already started. It doesn't start another.`,
        };
        if (!option) return [askAgain];
        const startNew = {
          ...option,
          creditId: startNewId(reset),
          label: `${reset.label}: ${START_NEW_LABEL}`,
          description:
            "Only if your limits show that the last one was not used. Otherwise this uses a second one.",
        };
        return [askAgain, startNew];
      }),
      ...offered.filter(({ label }) => !unconfirmed.some((reset) => reset.label === label)),
    ],
  };
};

export const makeResetClaims = (
  newRequestId: Effect.Effect<string, PlatformError.PlatformError>,
): ResetClaims => {
  /** Each account's latest use, kept once it ends for the requests that started before then. */
  const latest = new Map<string, Use>();
  let ended = 0;

  const claim = Effect.fnUntraced(function* (
    request: ResetRequest,
    account: ResetAccount,
    records: Records,
  ) {
    const { provider, requested } = request;
    const resets = account.resetsFor(yield* request.getSnapshot);
    // The resets on screen belong to this person. Someone who signed in since then has their own.
    if (!resets) {
      return yield* refuse(
        `These limits are not from ${provider}'s current sign-in, so nothing was used now. Refresh them and try again.`,
      );
    }
    const saved = records.all();
    const now = yield* currentTime;
    // A clock that was ahead can leave a time in the future, which must not hold anything back.
    const isRecent = (at: number) => Math.abs(now - at) <= WINDOW_MS;

    const ask = ({ grantId, requestId }: SavedReset, isRetry: boolean) =>
      Effect.andThen(requireUsageAccess(request), resets.use({ id: grantId, requestId, isRetry }));
    const wentThrough = Effect.fnUntraced(function* (
      reset: SavedReset,
      outcome: ProviderConsumeResetCreditOutcome,
    ) {
      // Without this, the next request asks about the same reset again.
      yield* records
        .save({ ...reset, wentThroughAt: yield* currentTime })
        .pipe(Effect.ignore({ log: true }));
      return { reset, outcome, late: !isRecent(reset.startedAt) };
    });
    /** An earlier request may have used it, so a refusal of this one settles nothing. */
    const askAgain = Effect.fnUntraced(function* (reset: SavedReset) {
      const stillUnknown = (reason: string, cause?: unknown) =>
        refuse(
          `${reset.label}: ${provider} still has not confirmed the one you used first, so it may or may not have been used. No other was used now. ${reason}If your limits show that it was not used, pick "${START_NEW_LABEL}".`,
          cause,
        );
      const outcome = yield* ask(reset, true).pipe(
        Effect.mapError((error) =>
          stillUnknown(isResetRefused(error) ? `${error.message} ` : "", error),
        ),
      );
      if (outcome === "nothingToReset") {
        return yield* stillUnknown(`${provider} says there is nothing to reset now. `);
      }
      if (outcome === "noCredit") {
        return yield* stillUnknown(`${provider} no longer offers it: used or expired. `);
      }
      return yield* wentThrough(reset, outcome);
    });

    const givenUp = saved.find((reset) => isUnconfirmed(reset) && startNewId(reset) === requested);
    if (!givenUp && requested?.startsWith(START_NEW)) {
      return yield* refuse(
        "That choice is out of date, so nothing was used now. Refresh your limits and check them again.",
      );
    }
    // A request that names no reset means the latest one whose answer may not have arrived.
    const unnamed =
      requested === undefined && resets.onlyKind === undefined
        ? saved.filter(({ told }) => !told).toSorted((a, b) => b.startedAt - a.startedAt)[0]
        : undefined;
    if (unnamed && isUnconfirmed(unnamed) && !isRecent(unnamed.startedAt)) {
      return yield* refuse(
        `${unnamed.label}: ${provider} never confirmed the one you used first, so nothing was used now. Pick that kind to ask about the same one, or pick another kind.`,
      );
    }

    // Asking about a saved reset doesn't need the list, so it is only read when something else does.
    const offered = yield* Effect.cached(resets.list);
    const wanted = givenUp?.grantId ?? requested ?? resets.next;
    const grant = Effect.map(
      offered,
      (grants) =>
        grants.find(({ id }) => id === wanted) ?? grants.find(({ kind }) => kind === givenUp?.kind),
    );
    // The screen has one button for each kind, whichever reset of that kind it names.
    const kind =
      resets.onlyKind ??
      (givenUp ?? unnamed ?? saved.find(({ grantId }) => grantId === requested))?.kind ??
      (yield* grant)?.kind;
    const last = saved.find((reset) => reset.kind === kind);
    if (last && last !== givenUp) {
      if (last.wentThroughAt === undefined) return yield* askAgain(last);
      if (isRecent(last.wentThroughAt)) {
        return yield* refuse(
          `${last.label}: the one you just used went through, so no other was used. Check your limits. You can use another after 10 minutes.`,
        );
      }
      if (!last.told) {
        yield* records.save({ ...last, told: true }).pipe(Effect.ignore({ log: true }));
        return yield* refuse(
          `${last.label}: the last one you used went through, so no other was used now. Check your limits, then try again to use another.`,
        );
      }
    }

    const chosen = yield* grant;
    if (!chosen) return undefined;
    const grants = yield* offered;
    const leftOf = ({ grantId }: SavedReset) => grants.find(({ id }) => id === grantId)?.left ?? 0;
    const other = saved.find(
      (reset) =>
        reset.kind !== chosen.kind &&
        isUnconfirmed(reset) &&
        isRecent(reset.startedAt) &&
        leftOf(reset) >= reset.left,
    );
    if (other) {
      return yield* refuse(
        `${other.label}: ${provider} has not confirmed the one you used first. Try it again before using another.`,
      );
    }
    const reset: SavedReset = {
      kind: chosen.kind,
      requestId: yield* newRequestId,
      grantId: chosen.id,
      label: chosen.label,
      left: chosen.left,
      startedAt: now,
    };
    yield* records
      .save(reset)
      .pipe(
        Effect.mapError((cause) =>
          refuse("This reset could not be saved first, so nothing was used now.", cause),
        ),
      );
    // It used nothing, so what was saved before still holds, even one the person gave up on. If this
    // fails, the next request only asks about the same reset again.
    const undo = (last ? records.save(last) : records.forget(reset)).pipe(
      Effect.ignore({ log: true }),
    );
    const outcome = yield* ask(reset, false).pipe(
      Effect.catch((error) =>
        isResetRefused(error)
          ? Effect.andThen(undo, Effect.fail(error))
          : refuse(
              `${reset.label}: ${provider} did not confirm it, so it may or may not have been used. Try the same one again on this computer to ask about it. Another computer could use a second one.`,
              error,
            ),
      ),
    );
    if (outcome === "reset") return yield* wentThrough(reset, outcome);
    yield* undo;
    return { reset, outcome, late: false };
  });

  const answer = Effect.fnUntraced(function* (
    request: ResetRequest,
    account: ResetAccount,
    file: string,
  ) {
    const records = yield* openRecords(request.provider, file);
    const claimed = yield* claim(request, account, records).pipe(
      // The screen then offers what can be done about a reset that is unconfirmed.
      Effect.tapError(() =>
        records.all().some(isUnconfirmed) ? request.refresh("nothingToReset") : Effect.void,
      ),
    );
    const outcome = claimed?.outcome ?? "noCredit";
    const refreshed = yield* request.refresh(outcome);
    if (claimed?.late) {
      return yield* refuse(
        `${claimed.reset.label}: the one you started earlier went through, and only that one was used. Check your limits before using another.`,
      );
    }
    if (!refreshed) {
      return yield* refuse(
        `The reset was applied, but ${request.provider} could not confirm the new limits. Refresh to check.`,
      );
    }
    const { requested } = request;
    return { requested, grantId: claimed?.reset.grantId, outcome } satisfies Answer;
  });

  const use: ResetClaims["use"] = Effect.fn("ResetClaims.use")(function* (
    request,
  ): Effect.fn.Return<ProviderConsumeResetCreditOutcome, Failure, Services | Scope.Scope> {
    // Taken before anything is read, so a request that overlaps another always joins it.
    const endedBefore = ended;
    yield* requireUsageAccess(request);
    const account = yield* request.account;
    const file = yield* recordsFile(request, account);
    const mine: Use = {
      answer: yield* Deferred.make<Exit.Exit<Answer, Failure>>(),
      endedAt: Infinity,
    };

    const { exit, joined } = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const other = latest.get(file);
        if (other !== undefined && other.endedAt > endedBefore) return other;
        latest.set(file, mine);
        return undefined;
      }),
      (other) =>
        other === undefined
          ? answer(request, account, file).pipe(
              Effect.exit,
              Effect.map((exit) => ({ exit, joined: false })),
            )
          : Deferred.await(other.answer).pipe(Effect.map((exit) => ({ exit, joined: true }))),
      (other, used) =>
        other === undefined
          ? Effect.suspend(() => {
              mine.endedAt = ++ended;
              return Deferred.succeed(
                mine.answer,
                Exit.isSuccess(used) ? used.value.exit : Exit.failCause(used.cause),
              );
            })
          : Effect.void,
    );
    if (joined) {
      // The window that started it closed before the answer came, so ask about the same reset.
      if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) return yield* use(request);
      const { requested, grantId, outcome } = yield* exit;
      if (request.requested !== undefined && ![requested, grantId].includes(request.requested)) {
        return yield* refuse(
          "Another reset was being used on this account, so this one was not. Check your limits before trying again.",
        );
      }
      return outcome;
    }
    return (yield* exit).outcome;
  }, Effect.scoped);

  const show: ResetClaims["show"] = Effect.fn("ResetClaims.show")(
    function* (owner, credits) {
      const file = yield* recordsFile(owner, yield* owner.account);
      const records = yield* openRecords(owner.provider, file);
      return showUnconfirmed(owner.provider, credits, records.all());
    },
    // Without a record that can be read, `use` refuses and says why.
    (effect, _, credits) => Effect.orElseSucceed(Effect.scoped(effect), () => credits),
  );

  return { use, show };
};
