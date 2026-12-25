/**
 * Uses a banked reset. A reset can't be undone, so anything uncertain uses none and says so.
 *
 * Each reset is saved before the provider is asked for it, under an ID that the provider counts
 * once. A retry, a second window or a restarted server finds it and asks about the same one. This
 * holds for one server: a second server or computer signed in to the same account has its own record.
 */
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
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

/** How long an unanswered reset, or one that was just used, holds back another. */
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
  /** When the provider was last asked about it. */
  askedAt: Schema.Number,
  /** Missing while the reset may or may not have gone through. */
  wentThroughAt: Schema.optional(Schema.Number),
  /** The server has answered whoever asked. */
  told: Schema.optional(Schema.Boolean),
});
type SavedReset = typeof SavedReset.Type;
const SavedResets = Schema.fromJsonString(Schema.Array(SavedReset));
const decodeSaved = Schema.decodeEffect(SavedResets);
const encodeSaved = Schema.encodeEffect(SavedResets);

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

export interface ResetRequest {
  readonly provider: "Claude" | "Codex";
  readonly stateDir: string;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly account: Effect.Effect<ResetAccount, ResetRefused, Scope.Scope>;
  /** The reset the person picked. Without one, the next reset their screen shows. */
  readonly requested: string | undefined;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /** Reads the limits again; false when they still show what they were before a reset. */
  readonly refresh: (outcome: ProviderConsumeResetCreditOutcome) => Effect.Effect<boolean>;
}

interface Answer {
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
}

const currentTime = Effect.map(DateTime.now, DateTime.toEpochMillis);

const requireUsageAccess = Effect.fnUntraced(function* (request: ResetRequest) {
  if (!(yield* request.usageAccess)) {
    return yield* refuse(
      `Usage access is off for this ${request.provider} account, so nothing was used now.`,
    );
  }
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
    // A record left behind only makes the next request ask about the same reset again.
    forget: (reset: SavedReset) => write(others(reset)).pipe(Effect.ignore({ log: true })),
  };
});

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
    const { provider } = request;
    const resets = account.resetsFor(yield* request.getSnapshot);
    // The resets on screen belong to this person. Someone who signed in since then has their own.
    if (!resets) {
      return yield* refuse(
        `These limits are not from ${provider}'s current sign-in, so nothing was used now. Refresh them and try again.`,
      );
    }
    const saved = records.all();
    // It went through, but the server stopped or the window closed before anyone heard.
    const untold = saved.find((reset) => reset.wentThroughAt !== undefined && !reset.told);
    if (untold) {
      return { grantId: untold.grantId, used: untold, outcome: "reset" as const, late: true };
    }

    const offered = yield* resets.list;
    const now = yield* currentTime;
    const isRecent = (at: number) => now - at <= WINDOW_MS;
    const leftOf = ({ grantId }: SavedReset) => offered.find(({ id }) => id === grantId)?.left ?? 0;
    const unanswered = saved.filter(({ wentThroughAt }) => wentThroughAt === undefined);
    const letGo = (reset: SavedReset, cause?: unknown) =>
      Effect.andThen(
        records.forget(reset),
        refuse(
          `${reset.label}: ${provider} never confirmed the one you used first, and it is gone now: used or expired. Check your limits before using another.`,
          cause,
        ),
      );

    // A retry that names no reset means the latest one without an answer, but only for a while.
    const unnamed =
      request.requested === undefined && resets.onlyKind === undefined
        ? unanswered.toSorted((a, b) => b.startedAt - a.startedAt)[0]
        : undefined;
    if (unnamed && !isRecent(unnamed.startedAt)) {
      if (!offered.some(({ kind }) => kind === unnamed.kind)) return yield* letGo(unnamed);
      return yield* refuse(
        `${unnamed.label}: ${provider} never confirmed the one you used first, so nothing was used now. Pick that kind to ask about the same one, or pick another kind.`,
      );
    }

    const wanted = request.requested ?? resets.next;
    const grant = offered.find(({ id }) => id === wanted);
    // The screen has one button for each kind, whichever reset of that kind it names.
    const kind =
      resets.onlyKind ??
      unnamed?.kind ??
      saved.find(({ grantId }) => grantId === request.requested)?.kind ??
      grant?.kind;
    const last = saved.find((reset) => reset.kind === kind);
    if (last?.wentThroughAt !== undefined && isRecent(last.wentThroughAt)) {
      return yield* refuse(
        `${last.label}: the one you just used went through, so no other was used. Check your limits. You can use another after 10 minutes.`,
      );
    }

    // Two requests got no answer, and long after the second one there are still as many left.
    const open = last?.wentThroughAt === undefined ? last : undefined;
    const wasNeverUsed =
      open !== undefined &&
      open.askedAt > open.startedAt &&
      !isRecent(open.askedAt) &&
      leftOf(open) === open.left;
    const isRetry = open !== undefined && !wasNeverUsed;
    let reset: SavedReset;
    if (isRetry) {
      reset = { ...open, askedAt: now };
    } else {
      const other = unanswered.find(
        (one) => one.kind !== kind && isRecent(one.askedAt) && leftOf(one) >= one.left,
      );
      if (other) {
        return yield* refuse(
          `${other.label}: ${provider} has not confirmed the one you used first. Try it again before using another.`,
        );
      }
      // That count could be out of date, so the new request is for the same reset.
      const chosen = wasNeverUsed ? offered.find(({ id }) => id === open.grantId) : grant;
      if (!chosen) return undefined;
      reset = {
        kind: chosen.kind,
        requestId: yield* newRequestId,
        grantId: chosen.id,
        label: chosen.label,
        left: chosen.left,
        startedAt: now,
        askedAt: now,
      };
    }
    yield* records
      .save(reset)
      .pipe(
        Effect.mapError((cause) =>
          refuse("This reset could not be saved first, so nothing was used now.", cause),
        ),
      );

    const late = !isRecent(reset.startedAt);
    const outcome = yield* requireUsageAccess(request).pipe(
      Effect.andThen(resets.use({ id: reset.grantId, requestId: reset.requestId, isRetry })),
      Effect.catch(
        Effect.fnUntraced(function* (error) {
          if (late && leftOf(reset) < reset.left) return yield* letGo(reset, error);
          if (isResetRefused(error)) {
            // A refusal is only about this attempt; an earlier one may still have gone through.
            if (!isRetry) yield* records.forget(reset);
            return yield* error;
          }
          const next = isRetry
            ? " If that keeps failing, wait 10 minutes before the next try."
            : "";
          return yield* refuse(
            `${reset.label}: ${provider} did not confirm it, so it may or may not have been used. Try the same one again; it can't be used twice.${next}`,
            error,
          );
        }),
      ),
    );
    // Nobody can tell whether the first request used it, so the person decides about another.
    if (isRetry && outcome === "noCredit") return yield* letGo(reset);
    const { grantId } = reset;
    if (outcome !== "reset" && !(isRetry && outcome === "alreadyRedeemed")) {
      yield* records.forget(reset);
      return { grantId, outcome, late: false };
    }
    const used: SavedReset = { ...reset, wentThroughAt: yield* currentTime };
    // Without this, the next request asks about the same reset again.
    yield* records.save(used).pipe(Effect.ignore({ log: true }));
    return { grantId, used, outcome, late };
  });

  const answer = Effect.fnUntraced(function* (
    request: ResetRequest,
    account: ResetAccount,
    file: string,
  ) {
    const records = yield* openRecords(request.provider, file);
    const claimed = yield* claim(request, account, records);
    const outcome = claimed?.outcome ?? "noCredit";
    const refreshed = yield* request.refresh(outcome);
    if (claimed?.used) {
      yield* records.save({ ...claimed.used, told: true }).pipe(Effect.ignore({ log: true }));
      if (claimed.late) {
        return yield* refuse(
          `${claimed.used.label}: the one you started earlier went through, and only that one was used. Check your limits before using another.`,
        );
      }
    }
    if (!refreshed) {
      return yield* refuse(
        `The reset was applied, but ${request.provider} could not confirm the new limits. Refresh to check.`,
      );
    }
    return { grantId: claimed?.grantId, outcome } satisfies Answer;
  });

  const use: ResetClaims["use"] = Effect.fn("ResetClaims.use")(function* (
    request,
  ): Effect.fn.Return<ProviderConsumeResetCreditOutcome, Failure, Services | Scope.Scope> {
    // Taken before anything is read, so a request that overlaps another always joins it.
    const endedBefore = ended;
    yield* requireUsageAccess(request);
    const account = yield* request.account;
    const path = yield* Path.Path;
    const records = `${request.provider.toLowerCase()}-resets`;
    const file = path.join(request.stateDir, records, `${account.key}.json`);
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
      const { grantId, outcome } = yield* exit;
      if (request.requested !== undefined && request.requested !== grantId) {
        return yield* refuse(
          "Another reset was being used on this account, so this one was not. Check your limits before trying again.",
        );
      }
      return outcome;
    }
    return (yield* exit).outcome;
  }, Effect.scoped);

  return { use };
};
