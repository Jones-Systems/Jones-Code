import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
import { makeFleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { JonesUpdates } from "../updates/service.ts";
import type { UnattendedSkip } from "./desktopInstall.ts";
import { makeOvernight, type Overnight } from "./overnight.ts";
import { OVERNIGHT_RULES, type OvernightDecision } from "./policy.ts";
import { withRecord } from "./store.ts";

const PASS_INTERVAL = "1 minute";
/** Builds appear a few times a day, and the window is hours long. */
const CHECK_INTERVAL_MS = 15 * 60_000;
const ALREADY_ATTEMPTED: UnattendedSkip = {
  code: "already-attempted",
  reason: "The available build already had its one unattended attempt.",
};
/** A laptop guard that failed is asked again this often; each answer checks two signatures. */
const GUARD_RETRY_MS = 5 * 60_000;

type LaptopUpdates = Pick<
  JonesUpdates["Service"],
  "state" | "check" | "download" | "desktopUnattended"
>;

const BUSY_PHASES: ReadonlySet<JonesUpdateState["phase"]> = new Set([
  "checking",
  "downloading",
  "verifying",
  "preparing",
  "installing",
]);

const skipOf = (decision: OvernightDecision): UnattendedSkip | undefined =>
  decision.ready ? undefined : { code: decision.code, reason: decision.reason };

/**
 * One pass of the laptop's overnight installer. It uses the ordinary check, download and install,
 * and creates no install plan: a plan would hold the hosts that follow this laptop. Every pass
 * that installs nothing in an open window records why.
 */
export const makeLaptopPass = (options: {
  readonly updates: LaptopUpdates;
  readonly overnight: Overnight;
}) => {
  const { updates, overnight } = options;
  let checkedAt: number | undefined;
  type Refused = { readonly handle: string; readonly at: number; readonly skip: UnattendedSkip };
  let guard: Refused | undefined;
  let kept: Refused | undefined;

  const note = (skip: UnattendedSkip) => overnight.noteSkip(skip);
  const noteOwnStage = (stagedHandle: string) =>
    withRecord(() => overnight.store.noteOwnStage(stagedHandle)).pipe(
      // Unrecorded, it counts as someone's choice and is only ever kept.
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not record the build this pass selected", { cause }),
      ),
    );
  const pass = Effect.fn("UnattendedUpdates.laptopPass")(function* () {
    const unattended = updates.desktopUnattended;
    const overnightState = yield* overnight.state;
    if (unattended === undefined || overnightState.kind !== "open") return;
    const now = yield* Clock.currentTimeMillis;
    if (overnightState.window.endsAt - now < OVERNIGHT_RULES.windowReserveMs)
      return yield* note({
        code: "window-ending",
        reason: "Too little of the overnight window was left to finish an installation.",
      });

    let state: JonesUpdateState | null = yield* updates.state();
    if (state === null)
      return yield* note({
        code: "updates-unavailable",
        reason: "This build does not install Jones Code updates.",
      });
    if (BUSY_PHASES.has(state.phase))
      return yield* note({
        code: "update-in-progress",
        reason: "Another update step was already running.",
      });
    // A newer build may replace an older stage, so a stage alone does not skip the check.
    if (checkedAt === undefined || now - checkedAt >= CHECK_INTERVAL_MS) {
      checkedAt = now;
      state = yield* updates.check;
    }
    const record = yield* withRecord(() => overnight.store.read()).pipe(Effect.option);
    if (record._tag === "None")
      return yield* note({
        code: "record-unreadable",
        reason: "Earlier unattended attempts could not be read, so none was started.",
      });
    const { attempts, ownStage } = record.value;
    const attemptOf = (sourceSha: string) =>
      attempts.find((attempt) => attempt.sourceSha === sourceSha);
    const offered = state.provenance;
    if (state.phase === "blocked" || state.phase === "error")
      return yield* note({
        code: "check-failed",
        reason: state.message ?? "The check for a new build did not complete.",
      });
    // Any other phase offers nothing to install, including one that reports a past rollback.
    if (
      offered === undefined ||
      offered.sourceSha === state.installedSource?.sha ||
      (state.phase !== "available" && state.phase !== "staged")
    )
      return yield* note({ code: "no-new-build", reason: "No newer build was available." });
    const spent = attemptOf(offered.sourceSha);
    const failedStage = spent === undefined ? undefined : state.stagedHandle;
    if (spent !== undefined) {
      // With nothing staged, the check already offered the newest build there is.
      if (failedStage === undefined || state.phase !== "staged" || spent.outcome === "started")
        return yield* note(ALREADY_ATTEMPTED);
      if (failedStage !== ownStage)
        return yield* note({
          code: "stage-kept",
          reason:
            "The selected build already had its one unattended attempt. The overnight pass did not select it, so it was kept, and newer builds wait until you replace it.",
        });
      if (kept?.handle === failedStage && now - kept.at < CHECK_INTERVAL_MS)
        return yield* note(kept.skip);
    }
    // Judged before the download too, so a busy night does not fetch a build it cannot install.
    const early = skipOf(yield* overnight.decide);
    if (early !== undefined) return yield* note(early);
    let sourceSha = offered.sourceSha;
    if (failedStage !== undefined) {
      const answer = yield* unattended.replace(
        failedStage,
        attempts.map((attempt) => attempt.sourceSha),
      );
      if ("skip" in answer) {
        kept = { handle: failedStage, at: now, skip: answer.skip };
        return yield* note(answer.skip);
      }
      state = answer.state;
      sourceSha = state.provenance?.sourceSha ?? sourceSha;
      if (state.stagedHandle !== undefined) yield* noteOwnStage(state.stagedHandle);
    } else if (state.stagedHandle === undefined || state.phase !== "staged") {
      state = yield* updates.download({ artifactId: offered.artifactId, sourceSha });
      if (state.phase === "staged" && state.stagedHandle !== undefined)
        yield* noteOwnStage(state.stagedHandle);
    }
    const { stagedHandle, environmentId, currentVersion, provenance } = state;
    if (
      state.phase !== "staged" ||
      stagedHandle === undefined ||
      environmentId === undefined ||
      currentVersion === undefined ||
      provenance?.sourceSha !== sourceSha ||
      attemptOf(sourceSha) !== undefined ||
      !state.capability.install
    )
      return yield* note({
        code: "stage-unavailable",
        reason: state.message ?? "The new build could not be prepared for installation.",
      });

    const asked = yield* Clock.currentTimeMillis;
    if (guard?.handle === stagedHandle && asked - guard.at < GUARD_RETRY_MS)
      return yield* note(guard.skip);
    const unready = yield* unattended.readiness(stagedHandle);
    guard = unready === undefined ? undefined : { handle: stagedHandle, at: asked, skip: unready };
    if (unready !== undefined) return yield* note(unready);

    const finalCheck = Effect.gen(function* () {
      const open = yield* overnight.state;
      const at = yield* Clock.currentTimeMillis;
      if (open.kind !== "open" || open.window.endsAt - at < OVERNIGHT_RULES.windowReserveMs)
        return {
          code: "window-ending",
          reason: "The overnight window or its setting changed before the installation started.",
        };
      return skipOf(yield* overnight.decide);
    });
    const skipped = yield* unattended.install(
      { environmentId, currentVersion, stagedHandle, continueRunningThreads: true },
      {
        finalCheck,
        beginAttempt: Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => withRecord(() => overnight.store.beginAttempt(sourceSha, at))),
          // An attempt that cannot be recorded could be repeated, so it does not start.
          Effect.orElseSucceed(() => false),
        ),
        onEnded: (reason) =>
          withRecord(() => overnight.store.finishAttempt(sourceSha, "not-installed", reason)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record a failed unattended install", { cause }),
            ),
            Effect.andThen(
              Effect.logWarning("The unattended install did not restart this app", { reason }),
            ),
          ),
      },
    );
    if (skipped !== undefined) return yield* note(skipped);
    yield* Effect.logInfo("Unattended install handed to the desktop app", {
      sourceSha,
    });
  });
  return () =>
    pass().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The overnight install pass failed", { cause }).pipe(
          Effect.andThen(
            note({ code: "pass-failed", reason: "The overnight check stopped unexpectedly." }),
          ),
        ),
      ),
    );
};

/** Runs only in the server a desktop app hosts. A following host applies the rules itself. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    // Recorded before the mode check: a dropped layer must show in every server's boot list.
    yield* bootWorkerStarted("unattended-updates");
    const config = yield* ServerConfig;
    const updates = yield* JonesUpdates;
    if (config.mode !== "desktop" || updates.desktopUnattended === undefined) return;
    const quiet = yield* makeFleetQuietSignals;
    // A desktop restart leaves queued runs held, so here they block instead of carrying over.
    const overnight = yield* makeOvernight({ quiet, queuesCarryOver: false });
    const pass = makeLaptopPass({ updates, overnight });
    yield* forkParked(pass().pipe(Effect.andThen(Effect.sleep(PASS_INTERVAL)), Effect.forever));
  }),
);
