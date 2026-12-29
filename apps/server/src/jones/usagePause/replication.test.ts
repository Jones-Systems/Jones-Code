import { makeLocalChecks } from "./LocalChecks.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { PauseCopy } from "@t3tools/contracts/jones/usagePause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import { TEST_PROVIDER_INSTANCE_ID } from "../../../testkit/PersistenceFixtures.ts";
import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Settings from "../../serverSettings.ts";
import { StartHolds } from "./admission.ts";
import * as Store from "./Store.ts";

const here = EnvironmentId.make("build-box");
const origin = EnvironmentId.make("studio");
const now = Date.parse("2026-03-17T19:12:28Z");

const driver = ProviderDriverKind.make("codex");
const copy: PauseCopy = {
  origin,
  revision: 2,
  triggers: [],
  rules: [{ id: "reserve", driver, expected: [], allow: [], mode: "on", floor: 150, fallback: 50 }],
  readings: [{ key: "known", driver, label: "Garden", left: 49, checked: now, reset: null }],
};

it.effect(
  "retries a stale probe once, persists before confirmation and restores a disconnected machine's hold",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      let retries = 0;
      const store = Store.layer.pipe(
        Layer.provide(
          Layer.succeed(Environment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(here),
          }),
        ),
      );
      const runtime = Layer.merge(makePersistenceLayers().layerAll, Settings.layerTest()).pipe(
        Layer.provideMerge(store),
      );
      const checks = makeLocalChecks(
        Effect.succeed({
          readings: [
            {
              driver,
              key: "stale",
              label: "Studio",
              left: 99,
              checked: now - 600_001,
              reset: null,
            },
          ],
          bindings: [{ driver, instanceId: TEST_PROVIDER_INSTANCE_ID }],
        }),
        Effect.sync(() => {
          retries++;
        }),
        () => [],
      );
      yield* Effect.gen(function* () {
        const { tick } = yield* checks;
        const holds = yield* StartHolds;
        const probe = yield* tick({ copy: { ...copy, probe: true }, session: "link" });
        expect(probe?.records).toEqual([]);
        expect(holds()).toEqual([]);
        expect(probe?.readings[0]?.left).toBeNull();
        const receipt = yield* tick({ copy, session: "link" });
        expect(receipt?.records[0]?.trigger).toMatchObject({
          at: now,
          total: 49,
          reason: "fallback",
        });
        expect(retries).toBe(1);
        expect(holds()[0]?.instances).toEqual([TEST_PROVIDER_INSTANCE_ID]);
        for (const [revision, session] of [
          [1, "link"],
          [3, "different-link"],
        ] as const) {
          yield* Effect.flip(tick({ copy: { ...copy, revision, rules: [] }, session }));
          expect(holds()).toHaveLength(1);
        }
      }).pipe(Effect.provide(runtime));
      yield* TestClock.adjust(60_000);
      yield* Effect.gen(function* () {
        expect((yield* StartHolds)()).toHaveLength(1);
        expect((yield* Store.Store).read().records[0]?.trigger?.at).toBe(now);
        const { tick } = yield* checks;
        yield* tick({
          copy: {
            ...copy,
            revision: 3,
            rules: copy.rules.map((rule) => ({ ...rule, mode: "off" as const })),
          },
          session: "link",
        });
        expect((yield* StartHolds)()).toEqual([]);
      }).pipe(Effect.provide(runtime));
    }).pipe(
      Effect.provide(
        Config.layerTest(process.cwd(), { prefix: "pause-fixture-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
