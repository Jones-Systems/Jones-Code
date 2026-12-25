/**
 * Uses a banked Claude reset, which can't be undone. Each one is saved before Claude is asked for it.
 * While nobody knows whether it was used, later requests ask about that same one, until Claude says
 * that it was used or the person starts a new one. Refusals and elapsed time don't end it.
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
import type * as HttpClient from "effect/http/HttpClient";

import {
  type ClaudeResetCreditError,
  consumeClaudeResetCredit,
  isSettledClaudeResetCreditFailure,
  readClaudeResetAccount,
  readClaudeResetGrants,
} from "../../provider/claudeResetCredits.ts";

/** How long an unconfirmed reset, or one that was just used, holds back another. */
const WINDOW_MS = 10 * 60_000;

/** The latest reset of one kind, as saved on disk. */
const SavedReset = Schema.Struct({
  kind: Schema.String,
  requestId: Schema.String,
  grantId: Schema.String,
  label: Schema.String,
  /** How many of these Claude had left before it was asked. */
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

export class ClaudeResetRefused extends Schema.TaggedError<ClaudeResetRefused>()(
  "ClaudeResetRefused",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string, cause?: unknown) =>
  new ClaudeResetRefused({ detail, ...(cause === undefined ? {} : { cause }) });

interface ResetOwner {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly stateDir: string;
}

export interface ClaudeResetRequest extends ResetOwner {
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
type Failure = ClaudeResetCreditError | ClaudeResetRefused | PlatformError.PlatformError;
type Services = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient;
type Account = Effect.Success<ReturnType<typeof readClaudeResetAccount>>;
type Records = Effect.Success<ReturnType<typeof openRecords>>;

export interface ClaudeResetClaims {
  readonly use: (
    request: ClaudeResetRequest,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, Failure, Services>;
  /** The resets to show. The person can ask about an unconfirmed one again, or give up on it. */
  readonly show: (
    owner: ResetOwner,
    credits: ServerProviderResetCredits | undefined,
  ) => Effect.Effect<
    ServerProviderResetCredits | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  >;
}

const currentTime = Effect.map(DateTime.now, DateTime.toEpochMillis);

const requireUsageAccess = Effect.fnUntraced(function* (request: ClaudeResetRequest) {
  if (!(yield* request.usageAccess))
    return yield* refuse("Usage access is off for this Claude account, so nothing was used now.");
});

const recordsFile = Effect.fnUntraced(function* (stateDir: string, account: Account) {
  const path = yield* Path.Path;
  const key = [account.organization, account.member]
    .map((id) => encodeURIComponent(id.toLowerCase()))
    .join("_");
  return path.join(stateDir, "claude-resets", `${key}.json`);
});

/** An account's saved resets: the latest of each kind. */
const openRecords = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  let resets = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeSaved),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed<ReadonlyArray<SavedReset>>([]),
    ),
    Effect.mapError((cause) =>
      refuse(
        `The record of your resets can't be read, so nothing was used now. Check your limits in Claude to see whether the last one went through, then delete this file to use resets here again: ${file}`,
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
  credits: ServerProviderResetCredits | undefined,
  saved: ReadonlyArray<SavedReset>,
): ServerProviderResetCredits | undefined => {
  const unconfirmed = saved.filter(isUnconfirmed);
  if (unconfirmed.length === 0) return credits;
  const offered = credits?.options ?? [];
  return {
    availableCount: 0,
    ...credits,
    unconfirmed: true,
    options: [
      ...unconfirmed.flatMap((reset) => {
        const option = offered.find(({ label }) => label === reset.label);
        const askAgain = {
          availableCount: 0,
          ...option,
          creditId: reset.grantId,
          label: `${reset.label} (not confirmed)`,
          description: "Asks Claude about the one you already started. It doesn't start another.",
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

export const makeClaudeResetClaims = (
  newRequestId: Effect.Effect<string, PlatformError.PlatformError>,
): ClaudeResetClaims => {
  /** Each account's latest use, kept once it ends for the requests that started before then. */
  const latest = new Map<string, Use>();
  let ended = 0;

  const claim = Effect.fnUntraced(function* (
    request: ClaudeResetRequest,
    account: Account,
    records: Records,
  ) {
    const { requested } = request;
    const { auth, usageLimits, version } = yield* request.getSnapshot;
    // The resets on screen belong to this person. Someone who signed in since then has their own.
    if (
      !version ||
      auth.workspaceId !== account.organization ||
      (auth.email ?? "").toLowerCase() !== account.email.toLowerCase()
    ) {
      return yield* refuse(
        "These limits are not from Claude's current sign-in, so nothing was used now. Refresh them and try again.",
      );
    }
    const saved = records.all();
    const now = yield* currentTime;
    // A clock that was ahead can leave a time in the future, which must not hold anything back.
    const isRecent = (at: number) => Math.abs(now - at) <= WINDOW_MS;

    const ask = ({ grantId, requestId }: SavedReset) =>
      Effect.andThen(
        requireUsageAccess(request),
        consumeClaudeResetCredit({ account, version, grantId, requestId }),
      );
    const wentThrough = Effect.fnUntraced(function* (
      reset: SavedReset,
      outcome: ProviderConsumeResetCreditOutcome,
    ) {
      // Without this, the next request asks Claude about the same reset again.
      yield* records
        .save({ ...reset, wentThroughAt: yield* currentTime })
        .pipe(Effect.ignore({ log: true }));
      return { reset, outcome, late: !isRecent(reset.startedAt) };
    });
    /** An earlier request may have used it, so a refusal of this one settles nothing. */
    const askAgain = Effect.fnUntraced(function* (reset: SavedReset) {
      const stillUnknown = (reason: string, cause?: unknown) =>
        refuse(
          `${reset.label}: Claude still has not confirmed the one you used first, so it may or may not have been used. No other was used now. ${reason}If your limits show that it was not used, pick "${START_NEW_LABEL}".`,
          cause,
        );
      const outcome = yield* ask(reset).pipe(
        Effect.mapError((error) =>
          stillUnknown(
            error._tag === "ClaudeResetRefused" || isSettledClaudeResetCreditFailure(error)
              ? `${error.message} `
              : "",
            error,
          ),
        ),
      );
      if (outcome === "nothingToReset") {
        return yield* stillUnknown("Claude says there is nothing to reset now. ");
      }
      if (outcome === "noCredit") {
        return yield* stillUnknown("Claude no longer offers it: used or expired. ");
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
      requested === undefined
        ? saved.filter(({ told }) => !told).toSorted((a, b) => b.startedAt - a.startedAt)[0]
        : undefined;
    if (unnamed && isUnconfirmed(unnamed) && !isRecent(unnamed.startedAt)) {
      return yield* refuse(
        `${unnamed.label}: Claude never confirmed the one you used first, so nothing was used now. Pick that kind to ask about the same one, or pick another kind.`,
      );
    }

    // Asking about a saved reset doesn't need the list, so it is only read when something else does.
    const offered = yield* Effect.cached(readClaudeResetGrants(account.token, version));
    const wanted = givenUp?.grantId ?? requested ?? usageLimits?.resetCredits?.nextCreditId;
    const grant = Effect.map(
      offered,
      (grants) =>
        grants.find(({ id }) => id === wanted) ?? grants.find(({ kind }) => kind === givenUp?.kind),
    );
    // The screen has one button for each kind, whichever reset of that kind it names.
    const kind =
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
        `${other.label}: Claude has not confirmed the one you used first. Try it again before using another.`,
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
    const outcome = yield* ask(reset).pipe(
      Effect.catch((error) =>
        error._tag === "ClaudeResetRefused" || isSettledClaudeResetCreditFailure(error)
          ? Effect.andThen(undo, Effect.fail(error))
          : refuse(
              `${reset.label}: Claude did not confirm it, so it may or may not have been used. Try the same one again on this computer to ask about it. Another computer could use a second one.`,
              error,
            ),
      ),
    );
    if (outcome === "reset") return yield* wentThrough(reset, outcome);
    yield* undo;
    return { reset, outcome, late: false };
  });

  const answer = Effect.fnUntraced(function* (
    request: ClaudeResetRequest,
    account: Account,
    file: string,
  ) {
    const records = yield* openRecords(file);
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
        "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
      );
    }
    const { requested } = request;
    return { requested, grantId: claimed?.reset.grantId, outcome } satisfies Answer;
  });

  const use: ClaudeResetClaims["use"] = Effect.fn("ClaudeResetClaims.use")(
    function* (request): Effect.fn.Return<ProviderConsumeResetCreditOutcome, Failure, Services> {
      // Taken before anything is read, so a request that overlaps another always joins it.
      const endedBefore = ended;
      yield* requireUsageAccess(request);
      const account = yield* readClaudeResetAccount(request);
      const file = yield* recordsFile(request.stateDir, account);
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
        // The window that started it closed before Claude answered, so ask about the same reset.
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
    },
  );

  const show: ClaudeResetClaims["show"] = Effect.fn("ClaudeResetClaims.show")(
    function* (owner, credits) {
      const account = yield* readClaudeResetAccount(owner);
      const records = yield* openRecords(yield* recordsFile(owner.stateDir, account));
      return showUnconfirmed(credits, records.all());
    },
    // Without a record that can be read, `use` refuses and says why.
    (effect, _, credits) => Effect.orElseSucceed(effect, () => credits),
  );

  return { use, show };
};
