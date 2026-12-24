import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { doStep, expectStep } from "../../testkit/story/Actors.ts";
import { createStoryStore, type HostRef, type StoryStep } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const { Vcs } = Story;

const encodeRefs = Schema.encodeSync(Schema.toCodecJson(VcsListRefsResult));

const refsServers = createStoryStore(() => ({ calls: 0, denied: true }));

const serveRefs = (box: HostRef): StoryStep =>
  doStep(`serve vcsListRefs on ${box.environmentId}, denied until allowed`, (state) => {
    const refsServer = refsServers.get(state);
    state.host(box).setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request }) =>
      Effect.sync(() => {
        refsServer.calls += 1;
        if (refsServer.denied) {
          socket.sendExitFail(request.id, {
            _tag: "EnvironmentAuthorizationError",
            message: "Missing scope",
            requiredScope: AuthSourceControlWriteScope,
          });
          return;
        }
        socket.sendExitSuccess(request.id, encodeRefs(Vcs.LIVE_REFS));
      }),
    );
  });

const expectCalls = (count: number): StoryStep =>
  expectStep(`vcsListRefs was called ${count} time(s)`, (state) => {
    expect(refsServers.get(state).calls).toBe(count);
  });

const grantRefs = doStep("grant the refs scope", (state) => {
  refsServers.get(state).denied = false;
});

describe("Spec: Jones VCS refs isolate a denied refresh until the session changes", () => {
  it.effect(
    "keeps cached refs without retrying a denied refresh, then recovers on a new session",
    () => {
      const box = Vcs.box("jones-vcs-denied-refresh");
      return Story.make({
        name: "jones-vcs-denied-refresh",
        hosts: [box],
        seedStorage: (storage) => Vcs.seedRefsCache(storage, box, "/repo"),
      })(
        Vcs.open(box, { refsServer: {} }),
        serveRefs(box),
        Vcs.followCachedRefs(box, { as: "repo-refs", cwd: "/repo" }),
        Vcs.expectCachedRefsPull(box, "repo-refs", [Vcs.CACHED_REFS]),
        Story.settle(12),
        expectCalls(1),
        Story.advance("5 minutes"),
        Story.settle(12),
        expectCalls(1),
        grantRefs,
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Vcs.expectCachedRefsPull(box, "repo-refs", [Vcs.LIVE_REFS]),
        expectCalls(2),
      );
    },
  );

  it.effect(
    "recomputes a denied refs atom after invalidation without replacing the connection",
    () => {
      const box = Vcs.box("jones-vcs-denied-atom");
      return Story.make({ name: "jones-vcs-denied-atom", hosts: [box] })(
        Vcs.open(box, { refsServer: {} }),
        serveRefs(box),
        Vcs.mountListRefs(box, "repo", { cwd: "/repo", limit: 100 }),
        Story.settle(12),
        expectCalls(1),
        grantRefs,
        Vcs.invalidateRefs(box),
        Vcs.awaitListRefsSuccess(box, "repo"),
        expectCalls(2),
        Story.Client.expectConnected(box, { generation: 1 }),
      );
    },
  );
});
