// oxlint-disable effecttsgo/node-builtin-import -- Check the server composition without starting a runtime.
import * as NodeFS from "node:fs";
import { assert, describe, it } from "@effect/vitest";

// Each Jones service has its own lifecycle tests, and none of them can notice a sync that drops
// its registration from the upstream composition file. These anchors pin the three server.ts
// hooks; they catch a dropped hook, not a mis-wired one.
const source = NodeFS.readFileSync(new URL("../../server.ts", import.meta.url), "utf8");
const startupSource = NodeFS.readFileSync(
  new URL("../../serverStartup.ts", import.meta.url),
  "utf8",
);

describe("server composition retains its Jones hooks", () => {
  it.each([
    {
      name: "the held-queue expiry worker",
      anchor: "  HeldQueueExpiry.layer.pipe(Layer.provide(Scheduler.layer)),\n",
    },
    {
      name: "workstream auto-routing for queue-dispatched threads",
      anchor: "        Layer.provide(WorkstreamAutoRoute.layer),\n",
    },
  ])("registers $name", ({ anchor }) => {
    assert.equal(source.split(anchor).length - 1, 1);
  });

  // An upstream sync once swapped this route for another preview route, so desktops dialled a
  // static catch-all and could never tell where an environment runs.
  it("mounts the upstream preview tunnel route", () => {
    assert.equal(source.split("    PreviewTunnel.routeLayer,\n").length - 1, 1);
  });

  it("asserts server process placement before layerServer reads any configuration", () => {
    const start = startupSource.indexOf("const layerServer = Layer.unwrap(");
    assert.isAbove(start, -1);
    const body = startupSource.slice(start);
    const placement = body.indexOf("yield* Effect.sync(() => assertServerProcessPlacement());");
    const firstConfigRead = body.indexOf("yield* ServerConfig.ServerConfig");
    assert.isAbove(placement, -1);
    assert.isAbove(firstConfigRead, -1);
    assert.isBelow(placement, firstConfigRead);
  });
});
