import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { makeFleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { JonesUpdates } from "../updates/service.ts";
import type { UnattendedSkip } from "./desktopInstall.ts";
import { makeOvernight, type Overnight } from "./overnight.ts";
import { OVERNIGHT_RULES, type OvernightDecision } from "./policy.ts";
import { withRecord } from "./store.ts";

const PASS_INTERVAL = "1 minute";
/** Builds appear a few times a day, and the window is hours long. */
const CHECK_INTERVAL_MS = 15 * 60_000;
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
  let guard:
    | { readonly handle: string; readonly at: number; readonly skip: UnattendedSkip }
    | undefined;

  const note = (skip: UnattendedSkip) => overnight.noteSkip(skip);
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
    const attempts = yield* withRecord(() => overnight.store.read()).pipe(
      Effect.map((record) => record.attempts),
      Effect.option,
    );
    if (attempts._tag === "None")
      return yield* note({
        code: "record-unreadable",
        reason: "Earlier unattended attempts could not be read, so none was started.",
      });
    const attempted = (sourceSha: string) =>
      attempts.value.some((attempt) => attempt.sourceSha === sourceSha);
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
    if (attempted(offered.sourceSha))
      return yield* note({
        code: "already-attempted",
        reason: "The available build already had its one unattended attempt.",
      });
    // Judged before the download too, so a busy night does not fetch a build it cannot install.
    const early = skipOf(yield* overnight.decide);
    if (early !== undefined) return yield* note(early);
    if (state.stagedHandle === undefined || state.phase !== "staged")
      state = yield* updates.download({
        artifactId: offered.artifactId,
        sourceSha: offered.sourceSha,
      });
    const { stagedHandle, environmentId, currentVersion, provenance } = state;
    if (
      state.phase !== "staged" ||
      stagedHandle === undefined ||
      environmentId === undefined ||
      currentVersion === undefined ||
      provenance?.sourceSha !== offered.sourceSha ||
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
          Effect.flatMap((at) =>
            withRecord(() => overnight.store.beginAttempt(offered.sourceSha, at)),
          ),
          // An attempt that cannot be recorded could be repeated, so it does not start.
          Effect.orElseSucceed(() => false),
        ),
        onEnded: (reason) =>
          withRecord(() =>
            overnight.store.finishAttempt(offered.sourceSha, "not-installed", reason),
          ).pipe(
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
      sourceSha: offered.sourceSha,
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
