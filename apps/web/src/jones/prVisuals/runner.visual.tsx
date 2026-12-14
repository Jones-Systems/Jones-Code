// Entry point of one PR visuals side: `vp test run --config vite.visuals.config.ts`.
//
// It renders every selected scene in every selected theme against the real app and the
// in-process fake environment, takes the scenes' frames, and finishes by writing
// `<JONES_PR_VISUALS_OUT>/side-result.json`. The file is written only when every scene run
// completed, so a half-finished side can never be mistaken for evidence.
import type * as Context from "effect/Context";
import { afterAll, describe, it, vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import type { FakeDriver } from "../../../test/fakeEnvironment";
import {
  SIDE_RESULT_SCHEMA,
  createSceneContext,
  type CapturedFrameRecord,
  type SideResultEnvironment,
} from "./kit/sdk";
import { SCENES, SCENE_IDS, isSceneId, type SceneId } from "./scenes";

// The socket is the only fake layer; everything above it is the app's own.
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// A request-latency readout that follows live requests would differ from one run to the next.
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const visuals = await commands.visualsEnv();

const requested = visuals.scenarios.length === 0 ? [...SCENE_IDS] : visuals.scenarios;
const scenes: ReadonlyArray<SceneId> = [...new Set(requested)].map((id) => {
  if (!isSceneId(id)) {
    throw new Error(`Unknown PR visual scene "${id}". Known scenes: ${SCENE_IDS.join(", ")}.`);
  }
  return id;
});

const frames: CapturedFrameRecord[] = [];
let environment: SideResultEnvironment | null = null;
let completed = 0;
const expected = scenes.length * visuals.themes.length;

describe(`PR visuals (${visuals.side})`, () => {
  for (const sceneId of scenes) {
    for (const theme of visuals.themes) {
      it(`${sceneId} in the ${theme} theme`, async () => {
        // Disposing unmounts the app and restores the clock, the stores and the fake
        // environment, so the next scene starts from a clean page.
        await using ctx = createSceneContext({ side: visuals.side, theme, scenarioId: sceneId });
        await SCENES[sceneId].run(ctx);
        if (ctx.frames.length === 0) {
          throw new Error(`Scene ${sceneId} (${theme}) produced no frames.`);
        }
        frames.push(...ctx.frames);
        environment ??= ctx.environment;
        completed += 1;
      });
    }
  }

  afterAll(async () => {
    if (completed !== expected) {
      throw new Error(
        `${completed} of ${expected} scene runs completed; no side result was written.`,
      );
    }
    if (environment === null) throw new Error("No scene reported its browser environment.");
    await commands.visualsWriteSideResult({
      schema: SIDE_RESULT_SCHEMA,
      side: visuals.side,
      revisionSha: visuals.revisionSha,
      environment,
      frames,
    });
  });
});
