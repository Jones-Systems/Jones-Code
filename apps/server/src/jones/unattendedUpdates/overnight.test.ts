import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  continuationLayer,
  seedRunningThread,
} from "../../orchestration-v2/ServerUpdateContinuation.testkit.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { FleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { readHostWork } from "../updates/hostWork.ts";
import { makeOvernight, overnightState, type Overnight } from "./overnight.ts";

const MINUTE = 60_000;
const opens = Date.parse("2027-01-02T01:00:00.000Z");
const on = { ...DEFAULT_UNATTENDED_UPDATES, enabled: true, timeZone: "UTC" };

describe("overnight state", () => {
  it("is off by default, and unusable without a zone or a real window", () => {
    expect(overnightState(DEFAULT_UNATTENDED_UPDATES, opens)).toEqual({ kind: "off" });
    expect(overnightState({ ...on, timeZone: null }, opens).kind).toBe("unusable");
    expect(overnightState({ ...on, windowEnd: on.windowStart }, opens).kind).toBe("unusable");
  });

  it("opens and closes with the window", () => {
    expect(overnightState(on, opens - 1).kind).toBe("closed");
    expect(overnightState(on, opens).kind).toBe("open");
    expect(overnightState(on, opens + 240 * MINUTE).kind).toBe("closed");
  });
});

/** The overnight rules over real stores on a host nobody uses. */
const withOvernight = <A, E>(
  body: (
    overnight: Overnight,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | ServerSettingsService | StoreServices>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(opens - 7 * 60 * MINUTE);
    const sql = yield* SqlClient.SqlClient;
    const quiet: FleetQuietSignals = {
      lastInputAt: Effect.succeed(0),
      runningTerminals: Effect.succeed(0),
      work: readHostWork.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => "unavailable" as const),
      ),
    };
    const overnight = yield* makeOvernight({ quiet, queuesCarryOver: false });
    // The sampler dates the running build first and then saves the setting it read.
    yield* Effect.promise(() =>
      vi.waitFor(async () => expect((await overnight.store.read()).enabled).toBe(true)),
    );
    return yield* body(overnight);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        continuationLayer({ unattendedUpdates: on, continueThreadsAfterServerUpdate: true }),
        ServerConfig.layerTest(process.cwd(), { prefix: "jones-overnight-" }),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("fixture-laptop")),
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("fixture-laptop"),
            label: "Laptop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "1",
            capabilities: { repositoryIdentity: false },
          }),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
type StoreServices = Layer.Success<ReturnType<typeof continuationLayer>>;

/** Asks every two minutes until the clock reaches `until`, and returns the last answer. */
const decideUntil = (overnight: Overnight, until: number) =>
  Effect.gen(function* () {
    let decision = yield* overnight.decide;
    while ((yield* Clock.currentTimeMillis) < until) {
      yield* TestClock.adjust("2 minutes");
      decision = yield* overnight.decide;
    }
    return decision;
  });

describe("overnight rules on a real host", () => {
  it.effect("lets a resumable agent restart once the count has settled", () =>
    withOvernight((overnight) =>
      Effect.gen(function* () {
        yield* seedRunningThread("overnight", ProjectId.make("project:overnight"));
        yield* TestClock.setTime(opens - 10 * MINUTE);
        expect(yield* decideUntil(overnight, opens - 2 * MINUTE)).toMatchObject({
          ready: false,
          agents: 1,
          code: "count-not-settled",
        });
        expect(yield* decideUntil(overnight, opens)).toEqual({ ready: true, agents: 1 });
      }),
    ),
  );

  it.effect("records a skip only while its own window is open", () =>
    withOvernight((overnight) =>
      Effect.gen(function* () {
        const skip = { code: "recent-input", reason: "There was input." };
        const saved = Effect.promise(async () => (await overnight.store.read()).window?.skips);
        yield* TestClock.setTime(opens - 1);
        yield* overnight.noteSkip(skip);
        expect(yield* saved).toBeUndefined();
        yield* TestClock.setTime(opens);
        yield* overnight.noteSkip(skip);
        expect(yield* saved).toMatchObject([skip]);
        const settings = yield* ServerSettingsService;
        yield* settings.updateSettings({ unattendedUpdates: { enabled: false } });
        expect(yield* overnight.state).toEqual({ kind: "off" });
      }),
    ),
  );
});
