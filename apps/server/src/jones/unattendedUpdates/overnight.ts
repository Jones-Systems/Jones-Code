import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../config.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { FleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { readOvernightAgentCount, readOvernightWork } from "./agentWork.ts";
import {
  createCalmTracker,
  OVERNIGHT_RULES,
  overnightAgentCount,
  overnightDecision,
  type OvernightDecision,
} from "./policy.ts";
import { createUnattendedStore, withRecord, type UnattendedStore } from "./store.ts";
import { overnightWindow, windowIsOpen, type OvernightWindow } from "./window.ts";

/** Often enough to notice a short burst of agents, and only near or inside the window. */
const SAMPLE_INTERVAL = "30 seconds";
/** Sampling starts this long before the window, so a calm evening counts from its first minute. */
const SAMPLE_LEAD_MS = OVERNIGHT_RULES.calmMs + 2 * 60_000;

export type OvernightState =
  | { readonly kind: "off" }
  /** The setting is on but cannot work yet. */
  | { readonly kind: "unusable"; readonly reason: string }
  | { readonly kind: "closed"; readonly window: OvernightWindow }
  | { readonly kind: "open"; readonly window: OvernightWindow };

export interface Overnight {
  readonly store: UnattendedStore;
  /** Whether this host's own setting is on and its own window is open. */
  readonly state: Effect.Effect<OvernightState>;
  /** The rules applied to one fresh reading of this host. */
  readonly decide: Effect.Effect<OvernightDecision>;
  /** Records why nothing was installed in the open window. */
  readonly noteSkip: (skip: {
    readonly code: string;
    readonly reason: string;
  }) => Effect.Effect<void>;
}

export function overnightState(
  settings: ServerSettings["unattendedUpdates"],
  now: number,
): OvernightState {
  if (!settings.enabled) return { kind: "off" };
  if (settings.timeZone === null)
    return {
      kind: "unusable",
      reason: "Overnight installs are on, but no time zone is chosen for the window.",
    };
  const window = overnightWindow(settings, now);
  if (window === undefined)
    return {
      kind: "unusable",
      reason: "Overnight installs are on, but the window or its time zone is not usable.",
    };
  return { kind: windowIsOpen(window, now) ? "open" : "closed", window };
}

/**
 * The overnight rules for this host, judging only its own work, setting and clock. A background
 * sampler follows the agent count from just before the window opens; with the setting off it reads
 * nothing but the setting.
 */
export const makeOvernight = Effect.fn("UnattendedUpdates.makeOvernight")(function* (options: {
  readonly quiet: FleetQuietSignals;
  /** True where the update itself carries queued runs to the next server. */
  readonly queuesCarryOver: boolean;
}) {
  const { quiet } = options;
  const config = yield* ServerConfig;
  const environment = yield* ServerEnvironment;
  const settingsService = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const store = createUnattendedStore(config.baseDir, DEFAULT_SERVER_SETTINGS.unattendedUpdates);
  const calm = createCalmTracker();
  let calmSince: number | null = null;
  let lastInstallAt: number | null = null;

  const settings = settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  const record = (work: () => Promise<unknown>) =>
    withRecord(work).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not save the unattended update record", { cause }),
      ),
      Effect.asVoid,
    );
  const sample = Effect.gen(function* () {
    const current = yield* settings;
    if (current === undefined) return;
    yield* record(() => store.noteSettings(current.unattendedUpdates));
    const now = yield* Clock.currentTimeMillis;
    const state = overnightState(current.unattendedUpdates, now);
    if (!("window" in state) || now < state.window.startsAt - SAMPLE_LEAD_MS) {
      calm.reset();
      calmSince = null;
      return;
    }
    const host = yield* quiet.work;
    const agents =
      host === "unavailable"
        ? host
        : yield* readOvernightAgentCount(host).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orElseSucceed(() => "unavailable" as const),
          );
    calmSince = calm.note(yield* Clock.currentTimeMillis, agents);
  });
  yield* forkParked(
    Effect.gen(function* () {
      const build = yield* environment.getDescriptor;
      const startedAt = yield* Clock.currentTimeMillis;
      lastInstallAt = yield* withRecord(() =>
        store.noteInstalled(
          { version: build.serverVersion, sourceSha: build.jonesSource?.sha },
          startedAt,
        ),
      ).pipe(
        // Without a date the last install counts as recent, which holds the rule for running agents.
        Effect.catch((cause) =>
          Effect.logWarning("Could not date the installed build", { cause }).pipe(Effect.as(null)),
        ),
      );
      return yield* sample.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The overnight agent count could not be sampled", { cause }),
        ),
        Effect.andThen(Effect.sleep(SAMPLE_INTERVAL)),
        Effect.forever,
      );
    }),
  );

  const state = Effect.gen(function* () {
    const current = yield* settings;
    return current === undefined
      ? { kind: "unusable" as const, reason: "This computer's settings could not be read." }
      : overnightState(current.unattendedUpdates, yield* Clock.currentTimeMillis);
  });
  const decide = Effect.gen(function* () {
    const current = yield* settings;
    const host = yield* quiet.work;
    const now = yield* Clock.currentTimeMillis;
    const work =
      current === undefined || host === "unavailable"
        ? ("unavailable" as const)
        : yield* readOvernightWork(host, current, now).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(ProjectionStoreV2, projections),
            Effect.orElseSucceed(() => "unavailable" as const),
          );
    // This reading is a sample too, so time the sampler slept through never counts as calm.
    calmSince = calm.note(now, work === "unavailable" ? work : overnightAgentCount(work));
    return overnightDecision({
      now,
      lastInputAt: yield* quiet.lastInputAt,
      runningTerminals: yield* quiet.runningTerminals,
      work,
      calmSince,
      lastInstallAt,
      continueThreads: current?.continueThreadsAfterServerUpdate === true,
      queuesCarryOver: options.queuesCarryOver,
    });
  });
  return {
    store,
    state,
    decide,
    noteSkip: Effect.fn("UnattendedUpdates.noteSkip")(function* (skip) {
      const current = yield* state;
      if (current.kind !== "open") return;
      const now = yield* Clock.currentTimeMillis;
      yield* record(() => store.noteSkip(current.window, skip, now));
    }),
  } satisfies Overnight;
});
