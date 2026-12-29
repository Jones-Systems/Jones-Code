import { makeLocalChecks } from "./LocalChecks.ts";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  type PauseCopy,
  type PauseMachine,
  PauseReceipt,
  type PauseReport,
  type PauseRecord,
} from "@t3tools/contracts/jones/usagePause";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Links from "../../peer/PeerLinks.ts";
import * as Peers from "../../peer/PeerMcpClient.ts";
import * as Providers from "../../provider/ProviderRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Settings from "../../serverSettings.ts";
import * as Sources from "../../usage/UsageLimitSources.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";
import * as Enforcement from "./Enforcement.ts";
import { inventory, latest } from "./policy.ts";
import * as Store from "./Store.ts";

export class PauseRules extends Context.Service<
  PauseRules,
  {
    readonly report: Effect.Effect<PauseReport>;
    readonly sendAnyway: (runId: RunId) => Effect.Effect<PauseReport>;
    readonly receive: (
      copy: PauseCopy,
      session: string,
    ) => Effect.Effect<PauseReceipt, OrchestratorMcpFailure>;
  }
>()("t3/jones/usagePause/PauseRules") {}

const make = Effect.gen(function* () {
  const store = yield* Store.Store;
  const { here } = store.read();
  const settings = yield* Settings.ServerSettingsService;
  const providers = yield* Providers.ProviderRegistry;
  const sources = yield* Sources.UsageLimitSources;
  const scheduler = yield* Scheduler.Scheduler;
  const environment = yield* Environment.ServerEnvironment;
  const links = yield* Links.PeerLinks;
  const peers = yield* Peers.PeerMcpClient;
  const outbox = yield* Outbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;
  const control = yield* Effect.context<
    | Threads.ThreadManagementService
    | Sessions.ProviderSessionManagerV2
    | Projection.ProjectionStoreV2
  >();
  const lock = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;
  const syncPermit = yield* Semaphore.make(1);
  let remote: readonly PauseMachine[] = [];
  let lastSync = 0;
  let sentRevision = 0;
  let sentTriggers = "";
  let nextRefresh = 0;
  const local = Effect.gen(function* () {
    return inventory(here, yield* providers.getProviders, yield* sources.current);
  });
  const { tick, checkedAt } = yield* makeLocalChecks(
    local,
    Effect.all([providers.refreshUsageLimits(undefined, { fresh: true }), sources.refresh], {
      concurrency: 2,
      discard: true,
    }),
    () => remote,
  );
  const sendCopies = Effect.fn("UsagePause.sendCopies")(function* (copy: PauseCopy) {
    const targets = yield* links.names;
    return yield* Effect.forEach(
      targets,
      ({ environmentId, label }) =>
        Effect.gen(function* () {
          const receipt = yield* peers
            .call({
              environmentId,
              tool: "t3_pause_replica",
              arguments: { ...copy },
              origin: { schemaVersion: "t3.linked-message-origin/v1", environmentId: here },
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              success: PauseReceipt,
            })
            .pipe(
              Effect.timeout(6000),
              Effect.orElseSucceed(() => null),
            );
          return {
            environmentId,
            label,
            receipt:
              receipt?.environmentId === environmentId && receipt.revision === copy.revision
                ? receipt
                : null,
          };
        }),
      { concurrency: 4 },
    );
  });
  const report = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const state = store.read();
    const { copies } = state;
    const records = Store.configuredRecords(state);
    const readings = latest((yield* local).readings, now);
    const revision = copies.find((c) => c.origin === here)?.revision ?? 0;
    const label = (yield* environment.getDescriptor).label;
    const targets = records.some((record) => record.origin === here)
      ? yield* links.names.pipe(Effect.orElseSucceed(() => []))
      : [];
    return {
      here,
      machines: [
        {
          environmentId: here,
          label,
          receipt: { environmentId: here, revision, checked: checkedAt(), records, readings },
        },
        ...targets.map((target) => {
          const m = remote.find((x) => x.environmentId === target.environmentId);
          return m?.receipt?.revision === revision && now >= lastSync && now - lastSync < 30_000
            ? m
            : { ...target, receipt: null };
        }),
      ],
    };
  });
  const scan = Effect.gen(function* () {
    const { rules } = (yield* settings.getSettings).usagePauseRules;
    const existing = store.read();
    if (!rules.length && !existing.copies.length) return;
    const original = existing.copies.find((c) => c.origin === here);
    // Discover other accounts before deciding whether a newly added floor fires.
    // A probe never installs a rule and never counts as an acknowledgement.
    if (
      rules.some(
        (r) =>
          r.mode !== "off" &&
          !original?.rules.some((old) => old.driver === r.driver && old.mode !== "off"),
      )
    ) {
      remote = yield* sendCopies({
        probe: true,
        origin: here,
        revision: (original?.revision ?? 0) + 1,
        rules,
        readings: [],
        triggers: [],
      }).pipe(Effect.orElseSucceed(() => []));
    }
    yield* lock.withPermits(1)(tick());
    yield* syncPermit
      .withPermitsIfAvailable(1)(sync)
      .pipe(
        Effect.catchCause(() => Effect.logWarning("Pause rule sync failed")),
        Effect.forkIn(scope),
      );
    const { records } = store.read();
    if (!records.some(Enforcement.needsCheck)) return;
    const now = yield* Clock.currentTimeMillis;
    const runs = yield* Enforcement.observe(records).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const work = Enforcement.actions(records, runs, now);
    const mark = (
      action: (typeof work)[number],
      field: "attempted" | "notified" | "requested" | "releasedAt",
    ) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const state = store.read();
          const updated = state.records.map((r): PauseRecord => ({
            ...r,
            entries: r.entries.map((e) =>
              e.runId === action.entry.runId
                ? field === "releasedAt"
                  ? { ...e, state: "released", releasedAt: now }
                  : { ...e, [field]: true }
                : e,
            ),
          }));
          yield* store.write({ ...state, records: updated });
          if (field === "releasedAt") yield* outbox.notifyAvailable();
        }),
      );
    yield* Effect.forEach(
      work,
      (action) =>
        Effect.gen(function* () {
          if (action.kind === "save") yield* mark(action, "attempted");
          const accepted = yield* Enforcement.dispatch(action).pipe(
            Effect.provideContext(control),
            Effect.timeout(5000),
            Effect.orElseSucceed(() => false),
          );
          if (accepted)
            yield* mark(
              action,
              action.kind === "save"
                ? "notified"
                : action.kind === "interrupt"
                  ? "requested"
                  : "releasedAt",
            );
        }),
      { concurrency: 8, discard: true },
    );
  });
  // Keep refreshes and partitioned links outside the local stop loop.
  const refresh = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < nextRefresh || !store.read().records.some((r) => r.rule.mode !== "off")) return;
    nextRefresh = now + 30_000;
    yield* Effect.all([providers.refreshUsageLimits(), sources.refresh], {
      concurrency: 2,
      discard: true,
    }).pipe(Effect.timeout(25_000));
  });
  const sync = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const original = store.read().copies.find((c) => c.origin === here);
    const triggers = store
      .read()
      .records.flatMap((r) =>
        r.origin === here && r.trigger && r.rule.mode === "on"
          ? [{ id: r.rule.id, decision: r.trigger }]
          : [],
      );
    const signature = canonicalJson(triggers);
    if (
      !original ||
      (sentRevision === original.revision && sentTriggers === signature && now - lastSync < 20_000)
    )
      return;
    const { origin, revision, rules } = original;
    const readings = latest(
      [...(yield* local).readings, ...original.readings].filter((r) =>
        rules.some((rule) => rule.driver === r.driver),
      ),
      now,
    );
    remote = yield* sendCopies({ origin, revision, rules, readings, triggers });
    lastSync = now;
    sentRevision = revision;
    sentTriggers = signature;
  });
  yield* scheduler.register("usage-pause", scan);
  yield* scheduler.register("usage-pause-refresh", refresh);
  const sendAnyway = (runId: RunId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const state = store.read();
        yield* store
          .write({ ...state, records: Enforcement.sendAnyway(state.records, runId) })
          .pipe(Effect.orDie);
        yield* outbox.notifyAvailable();
        return yield* report;
      }),
    );
  return PauseRules.of({
    report,
    sendAnyway,
    receive: Effect.fn("PauseRules.receive")((copy, session) =>
      lock
        .withPermits(1)(tick({ copy, session }))
        .pipe(
          Effect.filterOrFail(
            (receipt) => receipt !== undefined,
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Missing pause receipt.",
              }),
          ),
          Effect.tapError((cause) => Effect.logWarning("Pause rule copy failed", { cause })),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Pause rule copy could not be confirmed.",
              }),
          ),
        ),
    ),
  });
});
export const layer = Layer.effect(PauseRules, make);
