/**
 * Using a reset can't be undone. A request says which limits the person saw, and those have to match
 * the sign-in and the saved record right before it is sent. While nobody knows whether one was used, no
 * other is: that ends when the provider or the person says so, not with a refusal or time.
 */
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { accountIdentityDigest } from "../accountRouting/accountBinding.ts";

/** How long a press still means the reset before it. */
const WINDOW_MS = 10 * 60_000;

/** The latest reset of one kind and account, as saved on disk. */
const SavedReset = Schema.Struct({
  kind: Schema.String,
  requestId: Schema.String,
  grantId: Schema.String,
  label: Schema.String,
  /** What used it, for the statuses that name no account. */
  holder: Schema.String,
  workspaceId: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  memberId: Schema.optional(Schema.String),
  startedAt: Schema.Number,
  /** Missing while the reset may or may not have gone through. */
  wentThroughAt: Schema.optional(Schema.Number),
  /** A later request was told that it went through. The first answer may never have arrived. */
  told: Schema.optional(Schema.Boolean),
});
export type SavedReset = typeof SavedReset.Type;
export type SavedResets = ReadonlyArray<SavedReset>;
const SavedResetsFile = Schema.fromJsonString(Schema.Array(SavedReset));
const decodeSaved = Schema.decodeEffect(SavedResetsFile);
const encodeSaved = Schema.encodeEffect(SavedResetsFile);

export const isUnconfirmed = (reset: SavedReset) => reset.wentThroughAt === undefined;

/** What is known of an account. A provider doesn't always say all of it. */
export interface KnownAccount {
  readonly workspaceId?: string | undefined;
  readonly email?: string | undefined;
  readonly memberId?: string | undefined;
}
/** Nothing is used without these: they tell an account from every other one. */
export interface ResetIdentity extends KnownAccount {
  readonly workspaceId: string;
  readonly email: string;
}

const canBeSame = (a: string | undefined, b: string | undefined) =>
  !a || !b || a.toLowerCase() === b.toLowerCase();
/** A part that one of them doesn't name can be the same. A wrong guess holds back, never uses. */
export const canBeSameAccount = (a: KnownAccount, b: KnownAccount) =>
  canBeSame(a.workspaceId, b.workspaceId) &&
  (canBeSame(a.email, b.email) ||
    Boolean(a.memberId && b.memberId && canBeSame(a.memberId, b.memberId)));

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

const CHANGED =
  "This changed since your limits were shown, so nothing was used now. Look at your limits again before you use a reset.";

/** The signed-in account, read once so that its record and its reset are for the same one. */
export interface ResetAccount {
  readonly identity: ResetIdentity;
  /** Asked right before each request. False when someone else signed in since this was read. */
  readonly isStillSignedIn: Effect.Effect<boolean>;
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
  /** The `binding` of the limits that the person saw. */
  readonly binding: string | undefined;
  /** Reads the limits again; false when they still show what they were before a reset. */
  readonly refresh: (outcome: ProviderConsumeResetCreditOutcome) => Effect.Effect<boolean>;
}

type Failure = ResetRefused | PlatformError.PlatformError;
type Services = FileSystem.FileSystem | Path.Path;

export interface ResetClaims {
  readonly use: (
    request: ResetRequest,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, Failure, Services>;
  /** The latest resets used here, or undefined while the record can't be read. */
  readonly saved: (where: ResetRecords) => Effect.Effect<SavedResets | undefined, never, Services>;
  /** Names what a status shows, so that a request can be held to it. */
  readonly bindingOf: (
    provider: ResetRecords["provider"],
    account: KnownAccount,
    saved: SavedResets | undefined,
  ) => string | undefined;
  /** Emits when a reset was saved, its result became known or its record can be read again. */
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

const recordsFile = Effect.fnUntraced(function* ({ provider, stateDir }: ResetRecords) {
  const path = yield* Path.Path;
  return path.join(stateDir, `${provider.toLowerCase()}-resets.json`);
});

const readFile = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeSaved),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed<SavedResets>([]),
    ),
  );
});

export const makeResetClaims = Effect.fnUntraced(function* (
  newRequestId: Effect.Effect<string, PlatformError.PlatformError>,
  /** Tells this server from every other one, also when their state folders have the same path. */
  serverId: string,
) {
  const locks = { Claude: yield* Semaphore.make(1), Codex: yield* Semaphore.make(1) };
  /** What each file holds. Only a file that could be read is in here. */
  const known = new Map<string, SavedResets>();
  const unreadable = new Set<string>();
  const changes = yield* PubSub.sliding<void>(1);

  const saved: ResetClaims["saved"] = Effect.fnUntraced(function* (where) {
    const file = yield* recordsFile(where);
    if (!known.has(file)) {
      const resets = yield* readFile(file).pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not read saved resets", { cause })),
        Effect.orElseSucceed(() => undefined),
      );
      // A reset that was used in the meantime is newer than this.
      if (resets && !known.has(file)) known.set(file, resets);
      if (!resets) unreadable.add(file);
      else if (unreadable.delete(file)) yield* PubSub.publish(changes, undefined);
    }
    return known.get(file);
  });

  const bindingOf: ResetClaims["bindingOf"] = (provider, account, resets) => {
    const { workspaceId, email } = account;
    if (!workspaceId || !email) return undefined;
    const state = resets
      ?.filter((reset) => canBeSameAccount(reset, { workspaceId, email }))
      .map((reset) =>
        [reset.requestId, reset.startedAt, isUnconfirmed(reset) ? "unconfirmed" : "used"].join(" "),
      )
      .toSorted();
    return accountIdentityDigest(
      "reset-binding",
      JSON.stringify([
        serverId,
        provider,
        workspaceId.toLowerCase(),
        email.toLowerCase(),
        state ?? "unreadable",
      ]),
    );
  };

  /** One request at a time, so that nothing changes between comparing, saving and sending. */
  const claim = Effect.fnUntraced(function* (request: ResetRequest) {
    const { provider, requested, holder } = request;
    const account = yield* request.account;
    const { identity } = account;
    const isMine = (reset: SavedReset) => canBeSameAccount(reset, identity);

    const file = yield* recordsFile(request);
    let resets = yield* readFile(file).pipe(
      Effect.mapError((cause) =>
        refuse(
          `The record of your resets can't be read, so nothing was used now. Try again soon. If it stays this way, check your limits in ${provider} to see whether the last reset went through, then delete this file to use resets here again: ${file}`,
          cause,
        ),
      ),
    );
    known.set(file, resets);
    if (unreadable.delete(file)) yield* PubSub.publish(changes, undefined);
    const write = Effect.fnUntraced(function* (next: SavedResets) {
      yield* writeFileStringAtomically({ filePath: file, contents: yield* encodeSaved(next) });
      resets = next;
      known.set(file, next);
      yield* PubSub.publish(changes, undefined);
    }, Effect.uninterruptible);
    const writeFirst = (next: SavedResets) =>
      write(next).pipe(
        Effect.mapError((cause) =>
          refuse("This reset could not be saved first, so nothing was used now.", cause),
        ),
      );

    // An account can gain a member ID or change its email address. Its resets go along with it.
    const hasGained = (reset: SavedReset) =>
      isMine(reset) &&
      Object.entries(identity).some(
        ([part, value]) => value && value !== reset[part as keyof ResetIdentity],
      );
    if (resets.some(hasGained)) {
      yield* writeFirst(
        resets.map((reset) => (hasGained(reset) ? { ...reset, ...identity } : reset)),
      );
    }

    const binding = bindingOf(provider, identity, resets);
    if (request.binding === undefined) {
      return yield* refuse(
        "This app or agent didn't say which limits you saw, so nothing was used now. Update it, or read your limits again first.",
      );
    }
    if (request.binding !== binding) return yield* refuse(CHANGED);

    const mine = resets.filter(isMine).toSorted((a, b) => b.startedAt - a.startedAt);
    const before = resets;
    const now = yield* currentTime;
    // A clock that was ahead can leave a time in the future, which must not hold anything back.
    const isRecent = (at: number) => Math.abs(now - at) <= WINDOW_MS;

    const ask = Effect.fnUntraced(function* ({ grantId, requestId }: SavedReset, isRetry: boolean) {
      yield* requireUsageAccess(request);
      if (!(yield* account.isStillSignedIn)) return yield* refuse(CHANGED);
      return yield* account.use({ id: grantId, requestId, isRetry });
    });
    const change = (reset: SavedReset, changed: Partial<SavedReset>) =>
      write(resets.map((each) => (each === reset ? { ...reset, ...changed } : each))).pipe(
        Effect.ignore({ log: true }),
      );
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
    const list = yield* Effect.cached(account.list);
    const startNew = parseStartNew(requested);
    const wanted = (startNew ? startNew.grantId : requested) ?? account.next;
    const offered = Effect.map(list, (grants) => grants.find(({ id }) => id === wanted));
    // The screen has one button for each kind, whichever reset of that kind it names.
    const readKind = Effect.gen(function* () {
      return (
        account.onlyKind ??
        mine.find(({ grantId }) => grantId === requested)?.kind ??
        (yield* offered)?.kind
      );
    });

    const givenUp = startNew && mine.find(({ requestId }) => requestId === startNew.requestId);
    if (startNew && !(givenUp && isUnconfirmed(givenUp))) return yield* refuse(CHANGED);
    const unknown = mine.find((reset) => reset !== givenUp && isUnconfirmed(reset));
    if (unknown) {
      const isMeant =
        !startNew &&
        (requested === undefined ||
          requested === unknown.grantId ||
          (yield* readKind) === unknown.kind);
      if (isMeant) return yield* askAgain(unknown);
      return yield* refuse(
        `${unknown.label}: ${provider} has not confirmed the one you used first, so it may or may not have been used. No other was used now. Pick "${unknown.label}" to ask about that same one. ${howToEnd}`,
      );
    }

    // A request that names no reset means the latest one whose answer may not have arrived.
    const unheard = requested === undefined ? mine.find(({ told }) => !told) : undefined;
    const kind = unheard?.kind ?? (yield* readKind);
    const last = mine.find((reset) => reset !== givenUp && reset.kind === kind);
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
      found.kind === givenUp?.kind
        ? (yield* list).find(({ id }) => id === givenUp.grantId)
        : undefined;
    const chosen = again ?? found;
    const reset: SavedReset = {
      kind: chosen.kind,
      requestId: yield* account.requestIdFor?.(chosen.id) ?? newRequestId,
      grantId: chosen.id,
      label: chosen.label,
      holder,
      ...identity,
      startedAt: now,
    };
    const isReplaced = (each: SavedReset) =>
      each === givenUp || (isMine(each) && each.kind === reset.kind);
    yield* writeFirst([...before.filter((each) => !isReplaced(each)), reset]);
    // It used nothing, so what was saved before still holds, even one the person gave up on. If this
    // fails, the next request only asks about the same reset again.
    const undo = write(before).pipe(Effect.ignore({ log: true }));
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
  }, Effect.scoped);

  const use: ResetClaims["use"] = Effect.fn("ResetClaims.use")(function* (request) {
    yield* requireUsageAccess(request);
    const claimed = yield* claim(request).pipe(
      locks[request.provider].withPermits(1),
      // The person has to look at the limits again, and needs the current ones for that.
      Effect.tapError(() => request.refresh("nothingToReset")),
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
    return outcome;
  });

  return { use, saved, bindingOf, changes: Stream.fromPubSub(changes) } satisfies ResetClaims;
});
