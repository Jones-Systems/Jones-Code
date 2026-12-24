// oxlint-disable effecttsgo/node-builtin-import -- Mirror the native helper's SHA-256 address and lstat the socket without following links.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { JonesMigrationSeconds } from "@t3tools/contracts/jones/installPlan";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sendDesktopAppControlRequest } from "../../cli/app.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import * as Timing from "./migrationTiming.ts";

class MigrationTrialError extends Schema.TaggedError<MigrationTrialError>()("MigrationTrialError", {
  reason: Schema.Literals([
    "unavailable",
    "unknown",
    "invalid",
    "stale",
    "limit",
    "closed",
    "conflict",
    "confirmation",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return {
      unavailable:
        "No private migration helper is available for this home. Check the owner, base directory and installer version.",
      unknown:
        "Migration request outcome unknown. Check status before retrying. Reuse the same request ID and exact arguments.",
      invalid: "Invalid migration control request.",
      stale: "The migration trial changed. Check status again.",
      limit: "The total startup budget cannot exceed 1800 seconds.",
      closed: "The migration trial no longer accepts requests.",
      conflict: "That request ID already identifies a different action.",
      confirmation: "Review migration status and pass --confirm to stop this exact trial.",
    }[this.reason];
  }
}

const envelope = {
  protocol: Schema.Literal(1),
  action: Schema.Literals(["status", "extend", "stop"]),
  requestId: Schema.String,
};
export const TrialDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const source = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const isReply = Schema.is(
  Schema.Union([
    Schema.Struct({
      ...envelope,
      result: Schema.Literals(["invalid", "stale", "limit", "closed", "conflict"]),
    }),
    Schema.Struct({
      ...envelope,
      result: Schema.Literals(["status", "accepted"]),
      trialId: TrialDigest,
      transactionId: TrialDigest,
      environmentId: Schema.NonEmptyString,
      generation: Schema.NonEmptyString,
      profile: Schema.NonEmptyString,
      version: Schema.NonEmptyString,
      stagedHandle: TrialDigest,
      sourceSha: source,
      sourceTree: source,
      replayed: Schema.Boolean,
      seconds: Schema.NullOr(JonesMigrationSeconds),
      stopAccepted: Schema.Boolean,
      initialSeconds: JonesMigrationSeconds,
      budgetSeconds: JonesMigrationSeconds,
      maxSeconds: Schema.Literal(1800),
      elapsedSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      remainingSeconds: JonesMigrationSeconds,
      checkpointSeconds: Schema.Literal(90),
      checkpointReached: Schema.Boolean,
    }),
  ]),
);

type Target = {
  readonly trialId: string;
  readonly transactionId: string;
  readonly environmentId: string;
  readonly requestId: string;
};
type Action =
  | { readonly action: "status" }
  | (Target & { readonly action: "extend"; readonly seconds: number })
  | (Target & { readonly action: "stop"; readonly confirm: boolean });

// Reuse the bounded one-frame Unix client only. The activation helper owns this
// distinct socket while Electron and the server may both be down.
export const controlMigrationTrial = Effect.fn("MigrationTrial.control")(function* (
  baseDir: Option.Option<string>,
  action: Action,
) {
  if (action.action === "stop" && !action.confirm) {
    return yield* new MigrationTrialError({ reason: "confirmation" });
  }
  const userId = yield* HostProcess.UserId;
  if (userId === undefined) return yield* new MigrationTrialError({ reason: "unavailable" });
  const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const home = yield* resolveBaseDir(
    Option.getOrUndefined(baseDir) ?? Option.getOrUndefined(configured),
  );
  const address = yield* Effect.tryPromise({
    try: async () => {
      const canonical = await NodeFSP.realpath(home);
      const owner = await NodeFSP.lstat(canonical);
      if (!owner.isDirectory() || owner.uid !== userId) throw new Error("Unexpected home owner");
      const key = NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 32);
      const directory = `/tmp/jones-trial-${userId}-${key}`;
      const parent = await NodeFSP.lstat(directory);
      if (!parent.isDirectory() || parent.uid !== userId || (parent.mode & 0o777) !== 0o700)
        throw new Error("Untrusted migration directory");
      const address = `${directory}/control.sock`;
      const socket = await NodeFSP.lstat(address);
      if (!socket.isSocket() || socket.uid !== userId || (socket.mode & 0o777) !== 0o600)
        throw new Error("Untrusted migration socket");
      return { directory, address };
    },
    catch: (cause) => new MigrationTrialError({ reason: "unavailable", cause }),
  });
  const request =
    action.action === "status"
      ? { protocol: 1, ...action, requestId: yield* (yield* SecureRandom.SecureRandom).uuidV4() }
      : { protocol: 1, ...action };
  const reason = action.action === "status" ? "unavailable" : "unknown";
  const reply = yield* Effect.tryPromise({
    try: () =>
      sendDesktopAppControlRequest({
        address,
        userId,
        request,
        isResponse: isReply,
        timeoutMs: 3000,
        maxResponseBytes: 16384,
      }),
    catch: (cause) => new MigrationTrialError({ reason, cause }),
  });
  if (reply.action !== action.action) return yield* new MigrationTrialError({ reason });
  if (!("trialId" in reply)) return yield* new MigrationTrialError({ reason: reply.result });
  if (
    reply.result !== (action.action === "status" ? "status" : "accepted") ||
    reply.stopAccepted !== (action.action === "stop") ||
    reply.seconds !== (action.action === "extend" ? action.seconds : null) ||
    reply.initialSeconds > reply.budgetSeconds ||
    reply.remainingSeconds + reply.elapsedSeconds !== reply.budgetSeconds ||
    reply.checkpointReached !== reply.elapsedSeconds >= reply.checkpointSeconds ||
    (action.action !== "status" &&
      (reply.environmentId !== action.environmentId ||
        reply.transactionId !== action.transactionId ||
        reply.trialId !== action.trialId))
  )
    return yield* new MigrationTrialError({ reason });
  if (action.action !== "status") return reply;
  // A missing forecast is common before the backend opens its database. Never
  // present the last update's measurements as the current trial's estimate.
  const history = yield* Timing.MigrationTiming.pipe(
    Effect.flatMap((timing) => timing.read),
    Effect.provide(Timing.layer(home)),
  );
  const run = history?.runs.find((row) => row.transactionId === reply.transactionId);
  return {
    ...reply,
    migrationEstimate:
      run === undefined
        ? null
        : {
            // Null: at least one step has no comparable measurement, so the time is unknown.
            predictedMs: Timing.forecastMs(run.steps),
            actualMs: run.actualMs,
            outcome: run.outcome,
            steps: run.steps.length,
            unknownConfidenceSteps: run.steps.filter((step) => step.confidence === "unknown")
              .length,
          },
  };
});
