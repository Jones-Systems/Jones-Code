/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Reads Jones server sources for the static inventory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { unusedCorePorts } from "../testing/UnusedCorePorts.testkit.ts";
import * as WorkMode from "../workMode/WorkMode.ts";
import { BOOT_WORKERS } from "./BootWorkers.ts";
import { missingBootWorkers } from "./bootWorkers.testkit.ts";

const repoRoot = NodeURL.fileURLToPath(new URL("../../../../../", import.meta.url));
const jonesRoot = NodeURL.fileURLToPath(new URL("../", import.meta.url));

// Layer.effectDiscard layers whose worker records itself in another file.
const STARTED_ELSEWHERE: Readonly<Record<string, string>> = {
  "apps/server/src/jones/slotPool/runtime.ts":
    "SlotPoolReconciler.start marks slot-pool-reconciler",
};

const sources = NodeFS.readdirSync(jonesRoot, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !/\.(test|testkit|fixture)\.ts$/.test(file))
  .map((file) => {
    const path = NodePath.join(jonesRoot, file);
    return {
      path: NodePath.relative(repoRoot, path).split(NodePath.sep).join("/"),
      text: NodeFS.readFileSync(path, "utf8"),
    };
  })
  .toSorted((a, b) => a.path.localeCompare(b.path));

const markers = sources.flatMap(({ path, text }) =>
  Array.from(text.matchAll(/bootWorkerStarted\("([^"]+)"\)/g), (match) => ({
    id: match[1]!,
    path,
  })),
);

describe("Jones boot workers", () => {
  it("declares each worker once, in sorted order", () => {
    assert.deepStrictEqual([...BOOT_WORKERS], [...new Set(BOOT_WORKERS)].toSorted());
  });

  it("marks each declared worker at exactly one start site", () => {
    assert.deepStrictEqual(markers.map(({ id }) => id).toSorted(), [...BOOT_WORKERS]);
  });

  it("marks every Jones Layer.effectDiscard worker", () => {
    const unmarked = sources
      .filter(({ text }) => text.includes("Layer.effectDiscard("))
      .filter(({ text }) => !text.includes("bootWorkerStarted("))
      .map(({ path }) => path);
    assert.deepStrictEqual(unmarked, Object.keys(STARTED_ELSEWHERE).toSorted());
  });

  it("matches the checked-in boot manifest", async () => {
    const manifest = {
      schema: "jones.server-boot-manifest/v1",
      compositionRoot: "apps/server/src/server.ts",
      workers: markers
        .toSorted((a, b) => a.id.localeCompare(b.id))
        .map(({ id, path }) => ({ id, startedIn: path })),
    };
    await expect(`${JSON.stringify(manifest, null, 2)}\n`).toMatchFileSnapshot(
      "./boot-manifest.json",
    );
  });

  // The regression this check exists for: the composition provides a worker's service but never
  // starts it.
  describe("a composition that omits a worker", () => {
    const dependencies = Layer.mergeAll(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      Layer.mock(EventStore.EventStoreV2)({}),
      Layer.mock(Orchestrator.OrchestratorV2)(unusedCorePorts()),
      Layer.mock(ServerSettings.ServerSettingsService)({}),
      Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
    );
    const started = Layer.effectDiscard(
      WorkMode.WorkMode.pipe(Effect.flatMap((workMode) => workMode.start)),
    ).pipe(Layer.provide(WorkMode.layer));

    it.effect("is reported when only the service is provided", () =>
      Effect.gen(function* () {
        const missing = yield* missingBootWorkers(WorkMode.layer.pipe(Layer.provide(dependencies)));
        assert.include(missing, "work-mode");
      }),
    );

    it.effect("is not reported once the worker starts", () =>
      Effect.gen(function* () {
        const missing = yield* missingBootWorkers(started.pipe(Layer.provide(dependencies)));
        assert.notInclude(missing, "work-mode");
        assert.lengthOf(missing, BOOT_WORKERS.length - 1);
      }),
    );
  });
});
