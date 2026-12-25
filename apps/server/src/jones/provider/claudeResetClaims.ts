/**
 * Uses a banked Claude reset. A reset can't be undone, so anything uncertain uses none and says so.
 *
 * Each reset is saved before Claude is asked for it, under an ID that Claude counts once. A retry, a
 * second window or a restarted server finds it and asks about the same one. This holds for one
 * server: a second server or computer signed in to the same account has its own record.
 */
import { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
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

/** After this, a reset Claude never confirmed no longer holds back a different one. */
const RETRY_WINDOW_MS = 10 * 60_000;

/** An account's latest reset, as saved on disk. */
const SavedReset = Schema.Struct({
  requestId: Schema.String,
  grantId: Schema.String,
  label: Schema.String,
  startedAt: Schema.Number,
  /** Claude's answer. Missing while the reset may or may not have gone through. */
  outcome: Schema.optional(ProviderConsumeResetCreditOutcome),
  /** Whoever asked has heard the answer. */
  told: Schema.optional(Schema.Boolean),
});
type SavedReset = typeof SavedReset.Type;
const decodeSaved = Schema.decodeEffect(Schema.fromJsonString(SavedReset));
const encodeSaved = Schema.encodeEffect(Schema.fromJsonString(SavedReset));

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

export interface ClaudeResetRequest {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly stateDir: string;
  readonly usageAccess: Effect.Effect<boolean>;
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
type Failure = ClaudeResetCreditError | ClaudeResetRefused | PlatformError.PlatformError;
type Services = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient;
type Account = Effect.Success<ReturnType<typeof readClaudeResetAccount>>;

export interface ClaudeResetClaims {
  readonly use: (
    request: ClaudeResetRequest,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, Failure, Services>;
}

const requireUsageAccess = Effect.fnUntraced(function* (request: ClaudeResetRequest) {
  if (!(yield* request.usageAccess))
    return yield* refuse("Usage access is off for this Claude account, so nothing was used now.");
});

const readSaved = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeSaved),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError((cause) =>
      refuse(
        `The record of your last reset can't be read, so nothing was used now: ${file}`,
        cause,
      ),
    ),
  );
});

const save = (file: string, reset: SavedReset) =>
  encodeSaved(reset).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
  );

const forget = (file: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.remove(file, { force: true })),
    // A record left behind only makes the next request ask about the same reset again.
    Effect.ignore({ log: true }),
  );

export const makeClaudeResetClaims = (
  newRequestId: Effect.Effect<string, PlatformError.PlatformError>,
): ClaudeResetClaims => {
  /** Each account's latest use, kept once it ends for the requests that started before then. */
  const latest = new Map<string, Use>();
  let ended = 0;

  /** The reset to ask Claude for, or undefined when there is none. */
  const choose = Effect.fnUntraced(function* (
    account: Account,
    version: string,
    picked: string | undefined,
    wanted: string | undefined,
    unanswered: SavedReset | undefined,
    now: number,
  ) {
    // A retry that names no reset means the unanswered one, never the next in line.
    if (unanswered && (picked === undefined || picked === unanswered.grantId)) return unanswered;
    const grants = yield* readClaudeResetGrants(account.token, version);
    const grant = grants.find(({ id }) => id === wanted);
    if (unanswered) {
      // The screen has one button for each kind, so the same kind is the same button.
      if (grant?.label === unanswered.label) return unanswered;
      if (
        now - unanswered.startedAt <= RETRY_WINDOW_MS &&
        grants.some(({ id }) => id === unanswered.grantId)
      ) {
        return yield* refuse(
          `${unanswered.label}: Claude has not confirmed the one you used first. Try it again before using another.`,
        );
      }
    }
    if (!grant) return undefined;
    return {
      requestId: yield* newRequestId,
      grantId: grant.id,
      label: grant.label,
      startedAt: now,
    } satisfies SavedReset;
  });

  const claim = Effect.fnUntraced(function* (
    request: ClaudeResetRequest,
    account: Account,
    file: string,
  ) {
    const { auth, usageLimits, version } = yield* request.getSnapshot;
    // The resets on screen belong to this account. Someone who signed in since then has their own.
    if (!version || auth.workspaceId !== account.organization) {
      return yield* refuse(
        "These limits are not from Claude's current sign-in, so nothing was used now. Refresh them and try again.",
      );
    }
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const saved = yield* readSaved(file);
    // It went through, but the server stopped or the window closed before anyone heard.
    if (saved?.outcome === "reset" && !saved.told) return { reset: saved, late: true };

    const unanswered = saved?.outcome === undefined ? saved : undefined;
    const reset = yield* choose(
      account,
      version,
      request.requested,
      request.requested ?? usageLimits?.resetCredits?.nextCreditId,
      unanswered,
      now,
    );
    if (!reset) return undefined;
    const isRetry = reset === unanswered;
    const late = isRetry && now - reset.startedAt > RETRY_WINDOW_MS;
    if (!isRetry) {
      yield* save(file, reset).pipe(
        Effect.mapError((cause) =>
          refuse("This reset could not be saved first, so it was not used.", cause),
        ),
      );
    }
    const outcome = yield* requireUsageAccess(request).pipe(
      Effect.andThen(
        consumeClaudeResetCredit({
          account,
          version,
          grantId: reset.grantId,
          requestId: reset.requestId,
        }),
      ),
      Effect.catch(
        Effect.fnUntraced(function* (error) {
          const refused =
            error._tag === "ClaudeResetRefused" || isSettledClaudeResetCreditFailure(error);
          // A refusal is only about this attempt; an earlier one may still have gone through.
          if (refused && !isRetry) yield* forget(file);
          if (late) {
            const grants = yield* readClaudeResetGrants(account.token, version).pipe(Effect.option);
            if (Option.isSome(grants) && !grants.value.some(({ id }) => id === reset.grantId)) {
              yield* forget(file);
              return yield* refuse(
                `${reset.label}: Claude never confirmed the one you used first and no longer offers it. Check your limits before using another.`,
                error,
              );
            }
          }
          if (refused) return yield* error;
          return yield* refuse(
            `${reset.label}: Claude did not confirm it, so it may or may not have been used. Try the same one again; it can't be used twice.`,
            error,
          );
        }),
      ),
    );
    const answered: SavedReset = { ...reset, outcome };
    // Without this, the next request asks Claude about the same reset again.
    yield* save(file, answered).pipe(Effect.ignore({ log: true }));
    return { reset: answered, late };
  });

  const answer = Effect.fnUntraced(function* (
    request: ClaudeResetRequest,
    account: Account,
    file: string,
  ) {
    const claimed = yield* claim(request, account, file);
    const outcome = claimed?.reset.outcome ?? "noCredit";
    const refreshed = yield* request.refresh(outcome);
    if (claimed) {
      yield* save(file, { ...claimed.reset, told: true }).pipe(Effect.ignore({ log: true }));
      if (claimed.late && outcome === "reset") {
        return yield* refuse(
          `${claimed.reset.label}: the one you started earlier went through, and only that one was used. Check your limits before using another.`,
        );
      }
    }
    if (!refreshed) {
      return yield* refuse(
        "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
      );
    }
    return { grantId: claimed?.reset.grantId, outcome } satisfies Answer;
  });

  const use: ClaudeResetClaims["use"] = Effect.fn("ClaudeResetClaims.use")(
    function* (request): Effect.fn.Return<ProviderConsumeResetCreditOutcome, Failure, Services> {
      // Taken before anything is read, so a request that overlaps another always joins it.
      const endedBefore = ended;
      yield* requireUsageAccess(request);
      const account = yield* readClaudeResetAccount(request);
      const path = yield* Path.Path;
      const key = [account.organization, account.member]
        .map((id) => encodeURIComponent(id.toLowerCase()))
        .join("_");
      const file = path.join(request.stateDir, "claude-resets", `${key}.json`);
      const mine: Use = {
        answer: yield* Deferred.make<Exit.Exit<Answer, Failure>>(),
        endedAt: Infinity,
      };

      const { exit, joined } = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const other = latest.get(key);
          if (other !== undefined && other.endedAt > endedBefore) return other;
          latest.set(key, mine);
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
        const { grantId, outcome } = yield* exit;
        if (request.requested !== undefined && request.requested !== grantId) {
          return yield* refuse(
            "Another reset was being used on this account, so this one was not. Check your limits before trying again.",
          );
        }
        return outcome;
      }
      return (yield* exit).outcome;
    },
  );

  return { use };
};
