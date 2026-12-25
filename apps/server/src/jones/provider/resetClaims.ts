/**
 * Uses a banked reset, which can't be undone. Each one is saved before the provider is asked for it.
 * While nobody knows whether it was used, no other is. That ends when the provider says that it was
 * used, or when the person starts a new one. Refusals and elapsed time don't end it.
 */
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** How long a press still means the reset before it. */
const WINDOW_MS = 10 * 60_000;

/** The latest reset of one kind, as saved on disk. */
const SavedReset = Schema.Struct({
  kind: Schema.String,
  requestId: Schema.String,
  grantId: Schema.String,
  label: Schema.String,
  /** What used it, and for whose account, so that their limits show it while it is unconfirmed. */
  holder: Schema.String,
  email: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  startedAt: Schema.Number,
  /** Missing while the reset may or may not have gone through. */
  wentThroughAt: Schema.optional(Schema.Number),
  /** A later request was told that it went through. The first answer may never have arrived. */
  told: Schema.optional(Schema.Boolean),
});
export type SavedReset = typeof SavedReset.Type;
const SavedResets = Schema.fromJsonString(Schema.Array(SavedReset));
const decodeSaved = Schema.decodeEffect(SavedResets);
const encodeSaved = Schema.encodeEffect(SavedResets);

const isUnconfirmed = (reset: SavedReset) => reset.wentThroughAt === undefined;

/** Picked in place of a reset, this gives up on one unconfirmed request, no other, to use that one. */
const START_NEW = "after:";
export const startNewId = ({ requestId }: SavedReset, grantId: string) =>
  `${START_NEW}${requestId}:${grantId}`;
const parseStartNew = (requested: string | undefined) => {
  if (!requested?.startsWith(START_NEW)) return undefined;
  const [requestId, ...grantId] = requested.slice(START_NEW.length).split(":");
  return { requestId, grantId: grantId.join(":") || undefined };
};
export const START_NEW_LABEL = "I checked, start a new one";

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
export interface ResetAccount extends Pick<SavedReset, "email" | "workspaceId"> {
  /** Names the account's record. */
  readonly key: string;
  /** The account's resets, or undefined when the limits on screen are someone else's. */
  readonly resets: Effect.Effect<AccountResets | undefined>;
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
    }>,
    ResetRefused
  >;
  /** The ID that is sent for a reset, when it isn't a new one for each request. */
  readonly requestIdFor?: (id: string) => Effect.Effect<string>;
  /** Fails with ResetRefused only when this request can't have used one. */
  readonly use: (reset: {
    readonly id: string;
    /** The provider counts a repeated one once. */
    readonly requestId: string;
    readonly isRetry: boolean;
  }) => Effect.Effect<ProviderConsumeResetCreditOutcome, ResetRefused | { readonly _tag: string }>;
}

/** Where a server keeps the resets of one provider. */
export interface ResetRecords {
  readonly provider: "Claude" | "Codex";
  readonly stateDir: string;
}

export interface ResetRequest extends ResetRecords {
  readonly holder: string;
  readonly account: Effect.Effect<ResetAccount, ResetRefused, Scope.Scope>;
  readonly usageAccess: Effect.Effect<boolean>;
  /** The reset the person picked. Without one, the next reset their screen shows. */
  readonly requested: string | undefined;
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

export interface ResetClaims {
  readonly use: (
    request: ResetRequest,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, Failure, Services>;
  /** The resets that nobody knows the result of, for every account that used one here. */
  readonly unconfirmed: (
    where: ResetRecords,
  ) => Effect.Effect<ReadonlyArray<SavedReset>, never, Services>;
  /** Emits when a reset was saved or its result became known. */
  readonly changes: Stream.Stream<void>;
}

const currentTime = Effect.map(DateTime.now, DateTime.toEpochMillis);

const requireUsageAccess = Effect.fnUntraced(function* (request: ResetRequest) {
  if (!(yield* request.usageAccess)) {
    return yield* refuse(
      `Usage access is off for this ${request.provider} account, so nothing was used now.`,
    );
  }
});

const recordsFolder = Effect.fnUntraced(function* ({ provider, stateDir }: ResetRecords) {
  const path = yield* Path.Path;
  return path.join(stateDir, `${provider.toLowerCase()}-resets`);
});

const readResets = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeSaved),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed<ReadonlyArray<SavedReset>>([]),
    ),
  );
});

export const makeResetClaims = Effect.fnUntraced(function* (
  newRequestId: Effect.Effect<string, PlatformError.PlatformError>,
) {
  /** Each account's latest use, kept once it ends for the requests that started before then. */
  const latest = new Map<string, Use>();
  let ended = 0;
  /** What each account's file holds: its latest reset of each kind. */
  const known = new Map<string, ReadonlyArray<SavedReset>>();
  const foldersRead = new Set<string>();
  const changes = yield* PubSub.sliding<void>(1);

  const openRecords = Effect.fnUntraced(function* (
    provider: ResetRequest["provider"],
    file: string,
  ) {
    let resets = yield* readResets(file).pipe(
      Effect.mapError((cause) =>
        refuse(
          `The record of your resets can't be read, so nothing was used now. Check your limits in ${provider} to see whether the last one went through, then delete this file to use resets here again: ${file}`,
          cause,
        ),
      ),
    );
    known.set(file, resets);
    return {
      all: () => resets,
      write: Effect.fnUntraced(function* (next: ReadonlyArray<SavedReset>) {
        yield* writeFileStringAtomically({ filePath: file, contents: yield* encodeSaved(next) });
        resets = next;
        known.set(file, next);
        yield* PubSub.publish(changes, undefined);
      }, Effect.uninterruptible),
    };
  });
  type Records = Effect.Success<ReturnType<typeof openRecords>>;

  const readFolder = Effect.fnUntraced(function* (folder: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(folder).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(folder, name);
      // `use` says so when a record can't be read.
      const resets = yield* readResets(file).pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not read saved resets", { cause })),
        Effect.orElseSucceed(() => []),
      );
      // A reset that was used in the meantime is newer than this.
      if (!known.has(file)) known.set(file, resets);
    }
    foldersRead.add(folder);
  });

  const unconfirmed: ResetClaims["unconfirmed"] = Effect.fnUntraced(function* (where) {
    const path = yield* Path.Path;
    const folder = yield* recordsFolder(where);
    if (!foldersRead.has(folder)) yield* readFolder(folder).pipe(Effect.ignore({ log: true }));
    return [...known].flatMap(([file, resets]) =>
      path.dirname(file) === folder ? resets.filter(isUnconfirmed) : [],
    );
  });

  const claim = Effect.fnUntraced(function* (
    request: ResetRequest,
    account: ResetAccount,
    records: Records,
  ) {
    const { provider, requested, holder } = request;
    const resets = yield* account.resets;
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
    const change = (reset: SavedReset, changed: Partial<SavedReset>) =>
      records
        .write(records.all().map((each) => (each === reset ? { ...reset, ...changed } : each)))
        .pipe(Effect.ignore({ log: true }));
    const wentThrough = Effect.fnUntraced(function* (
      reset: SavedReset,
      outcome: ProviderConsumeResetCreditOutcome,
    ) {
      // If this can't be saved, the next request asks about the same reset again.
      yield* change(reset, { wentThroughAt: yield* currentTime });
      return { reset, outcome, late: !isRecent(reset.startedAt) };
    });
    const howToEnd = `If your limits show that it was not used, pick "${START_NEW_LABEL}".`;
    /** An earlier request may have used it, so a refusal of this one settles nothing. */
    const askAgain = Effect.fnUntraced(function* (reset: SavedReset) {
      const stillUnknown = (reason: string, cause?: unknown) =>
        refuse(
          `${reset.label}: ${provider} still has not confirmed the one you used first, so it may or may not have been used. No other was used now. ${reason}${howToEnd}`,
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

    // Asking about a saved reset doesn't need the list, so it is only read when something else does.
    const list = yield* Effect.cached(resets.list);
    const startNew = parseStartNew(requested);
    const wanted = (startNew ? startNew.grantId : requested) ?? resets.next;
    const offered = Effect.map(list, (grants) => grants.find(({ id }) => id === wanted));
    // The screen has one button for each kind, whichever reset of that kind it names.
    const readKind = Effect.gen(function* () {
      return (
        resets.onlyKind ??
        saved.find(({ grantId }) => grantId === requested)?.kind ??
        (yield* offered)?.kind
      );
    });

    const unknown = saved.find(isUnconfirmed);
    if (startNew && startNew.requestId !== unknown?.requestId) {
      return yield* refuse(
        "That choice is out of date, so nothing was used now. Refresh your limits and check them again.",
      );
    }
    if (unknown && !startNew) {
      // Without a name, it can only mean this one while the press before it is still recent.
      const isMeant =
        requested === unknown.grantId ||
        (requested === undefined && resets.onlyKind === undefined
          ? isRecent(unknown.startedAt)
          : (yield* readKind) === unknown.kind);
      if (isMeant) return yield* askAgain(unknown);
      return yield* refuse(
        `${unknown.label}: ${provider} has not confirmed the one you used first, so it may or may not have been used. No other was used now. Pick "${unknown.label}" to ask about that same one. ${howToEnd}`,
      );
    }

    // A request that names no reset means the latest one whose answer may not have arrived.
    const unheard =
      requested === undefined && resets.onlyKind === undefined
        ? saved.filter(({ told }) => !told).toSorted((a, b) => b.startedAt - a.startedAt)[0]
        : undefined;
    const kind = unheard?.kind ?? (yield* readKind);
    const last = saved.find((reset) => reset !== unknown && reset.kind === kind);
    if (last?.wentThroughAt !== undefined) {
      if (isRecent(last.wentThroughAt)) {
        return yield* refuse(
          `${last.label}: the one you just used went through, so no other was used. Check your limits. You can use another after 10 minutes.`,
        );
      }
      if (!last.told) {
        yield* change(last, { told: true });
        return yield* refuse(
          `${last.label}: the last one you used went through, so no other was used now. Check your limits, then try again to use another.`,
        );
      }
    }

    const found = yield* offered;
    if (!found) return undefined;
    // The same one again is the safest: if it was used after all, there may be none of it left.
    const again =
      found.kind === unknown?.kind
        ? (yield* list).find(({ id }) => id === unknown.grantId)
        : undefined;
    const chosen = again ?? found;
    const reset: SavedReset = {
      kind: chosen.kind,
      requestId: yield* resets.requestIdFor?.(chosen.id) ?? newRequestId,
      grantId: chosen.id,
      label: chosen.label,
      holder,
      email: account.email,
      workspaceId: account.workspaceId,
      startedAt: now,
    };
    yield* records
      .write([...saved.filter((each) => each !== unknown && each.kind !== reset.kind), reset])
      .pipe(
        Effect.mapError((cause) =>
          refuse("This reset could not be saved first, so nothing was used now.", cause),
        ),
      );
    // It used nothing, so what was saved before still holds, even one the person gave up on. If this
    // fails, the next request only asks about the same reset again.
    const undo = records.write(saved).pipe(Effect.ignore({ log: true }));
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
      // Whether to give up on an unconfirmed reset depends on what the limits show now.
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
    const path = yield* Path.Path;
    const file = path.join(yield* recordsFolder(request), `${account.key}.json`);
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

  return { use, unconfirmed, changes: Stream.fromPubSub(changes) } satisfies ResetClaims;
});
