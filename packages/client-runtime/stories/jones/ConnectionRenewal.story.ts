import { describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { doStep } from "../../testkit/story/Actors.ts";
import { createStoryStore, type HostRef, type StoryStep } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const { Auth } = Story;

const configGates = createStoryStore(() => ({
  gate: undefined as Deferred.Deferred<void> | undefined,
}));

const holdInitialConfig = (box: HostRef): StoryStep =>
  doStep(`hold the next initial config on ${box.environmentId}`, (state) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      configGates.get(state).gate = gate;
      state.host(box).setDeferInitialConfig(gate);
    }),
  );

const releaseInitialConfig = (box: HostRef): StoryStep =>
  doStep(`release the held initial config on ${box.environmentId}`, (state) =>
    Effect.gen(function* () {
      state.host(box).setDeferInitialConfig(null);
      const gate = configGates.get(state).gate;
      if (gate !== undefined) yield* Deferred.succeed(gate, undefined);
    }),
  );

describe("Spec: Jones connections renew their credential only once synchronized", () => {
  it.effect("does not renew a relay credential while the connection is still synchronizing", () => {
    const box = Story.Host.define("env-jones-renew-after-sync", {
      label: "Jones Renewal Box",
      httpBaseUrl: "https://jones-renewal.example.test",
      dpopEnabled: true,
    });
    return Story.make({
      name: "jones-renew-after-sync",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: "https://jones-renewal.example.test" }),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),

      // The next connection reuses a token whose renewal falls due 10s later.
      Auth.setRelayDpop(box, { expiresInMs: 70_000 }),
      holdInitialConfig(box),
      Auth.rememberCounts(box),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Story.Client.awaitPhase(box, "connecting", (s) => s.stage === "synchronizing"),
      Story.advance("12 seconds"),
      Story.settle(12),
      Auth.expectCounts(box, { relayConnectsDelta: 0 }),

      releaseInitialConfig(box),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Story.settle(12),
      Auth.expectCounts(box, { relayConnectsDelta: 0 }),
      // The synchronized lease starts renewal, which waits its minimum spacing first.
      Story.advance("6 seconds"),
      Story.settle(12),
      Auth.expectCounts(box, { relayConnectsDelta: 1 }),
    );
  });
});
