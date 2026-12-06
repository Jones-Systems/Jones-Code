import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  checkClaudeProviderStatus,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import { makeClaudeFullCapabilitiesProbe } from "./claudeUsageProbe.full.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped()),
  ).pipe(Layer.provide(NodeServices.layer)),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode("2.1.332\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  ),
);

const measuredAt = "2026-06-10T00:00:00.000Z";
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const resetCredits = { availableCount: 2 };
const fixture = (account: "a" | "b"): ClaudeCapabilitiesProbe => ({
  email: `${account}@example.com`,
  subscriptionType: "pro",
  tokenSource: "oauth",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [{ name: `command-${account}`, description: "Probe-only command" }],
  models: [{ value: `model-${account}`, displayName: "Probe-only model", description: "" }],
  usage: {
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 33, resets_at: "2026-06-10T05:00:00.000Z" } },
  },
  usageCheckedAt: measuredAt,
});

const makeScenario = Effect.fnUntraced(function* (
  input: {
    readonly pauseAt?: "capabilities" | "credits";
    readonly apiKeySource?: string;
    readonly tokenSource?: string;
    readonly environmentToken?: boolean;
    readonly usageAccess?: boolean;
    readonly creditsAvailable?: boolean;
  } = {},
) {
  const home = yield* HostProcess.HomeDirectory;
  const settings = yield* decodeClaudeSettings({ homePath: home });
  const organization = yield* Ref.make("org-a");
  const organizationReads = yield* Ref.make(0);
  const creditReads = yield* Ref.make(0);
  const probes = yield* Ref.make(0);
  const models = yield* Ref.make<ReadonlyArray<string>>([]);
  const began = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const pause = Deferred.succeed(began, undefined).pipe(Effect.andThen(Deferred.await(resume)));
  const full = yield* makeClaudeFullCapabilitiesProbe({
    cacheKey: "synthetic",
    usageAccess: Effect.succeed(input.usageAccess ?? true),
    oauthTokenOverridesSavedSignIn: input.environmentToken ?? false,
    readOrganizationId: Ref.update(organizationReads, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(organization)),
    ),
    readResetCredits: () =>
      Ref.getAndUpdate(creditReads, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 0 && input.pauseAt === "credits" ? pause : Effect.void,
        ),
        Effect.as(input.creditsAvailable === false ? undefined : resetCredits),
      ),
    probeCapabilities: Effect.gen(function* () {
      const count = yield* Ref.getAndUpdate(probes, (count) => count + 1);
      const account = (yield* Ref.get(organization)) === "org-a" ? "a" : "b";
      if (count === 0 && input.pauseAt === "capabilities") yield* pause;
      return {
        ...fixture(account),
        ...(input.apiKeySource === undefined ? {} : { apiKeySource: input.apiKeySource }),
        ...(input.tokenSource === undefined ? {} : { tokenSource: input.tokenSource }),
      };
    }),
    recordModels: (reported) =>
      Ref.set(
        models,
        reported.map(({ value }) => value),
      ),
  });
  const refresh = full.check(false, (probe) =>
    checkClaudeProviderStatus(
      settings,
      () => probe.capabilities,
      { HOME: home, SHELL: "/usr/bin/true" },
      home,
      undefined,
      undefined,
      probe.resetCredits,
    ),
  );
  return { organization, organizationReads, creditReads, probes, models, began, resume, refresh };
});

describe("Claude full provider refresh", () => {
  it.effect.each([
    { pauseAt: "capabilities", creditsAvailable: true },
    { pauseAt: "credits", creditsAvailable: true },
    { pauseAt: "credits", creditsAvailable: false },
  ] as const)(
    "drops a sign-in switch during $pauseAt (credit response: $creditsAvailable)",
    (input) =>
      Effect.gen(function* () {
        const test = yield* makeScenario(input);
        const refresh = yield* test.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(test.began);
        assert.deepStrictEqual(yield* Ref.get(test.models), []);
        yield* Ref.set(test.organization, "org-b");
        yield* Deferred.succeed(test.resume, undefined);
        assert.isUndefined(yield* Fiber.join(refresh));
        assert.deepStrictEqual(yield* Ref.get(test.models), []);
        assert.strictEqual(yield* Ref.get(test.creditReads), input.pauseAt === "credits" ? 1 : 0);

        const recovered = yield* test.refresh;
        assert.strictEqual(recovered?.auth.workspaceId, "org-b");
        assert.strictEqual(recovered?.auth.email, "b@example.com");
        assert.strictEqual(yield* Ref.get(test.probes), 2);
        assert.deepStrictEqual(yield* Ref.get(test.models), ["model-b"]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caches stable OAuth capabilities but verifies reset credits on every check", () =>
    Effect.gen(function* () {
      const test = yield* makeScenario({ apiKeySource: "none" });
      const first = yield* test.refresh;
      const second = yield* test.refresh;
      assert.strictEqual(first?.auth.workspaceId, "org-a");
      assert.strictEqual(first?.usageLimits?.checkedAt, measuredAt);
      assert.deepStrictEqual(second?.usageLimits?.resetCredits, resetCredits);
      assert.strictEqual(yield* Ref.get(test.probes), 1);
      assert.strictEqual(yield* Ref.get(test.creditReads), 2);
      assert.deepStrictEqual(yield* Ref.get(test.models), ["model-a"]);

      yield* Ref.set(test.organization, "org-b");
      const next = yield* test.refresh;
      assert.strictEqual(next?.auth.workspaceId, "org-b");
      assert.strictEqual(next?.auth.email, "b@example.com");
      assert.strictEqual(yield* Ref.get(test.probes), 2);
      assert.deepStrictEqual(yield* Ref.get(test.models), ["model-b"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { auth: "API key from the SDK", apiKeySource: "environment" },
    { auth: "API key token source", tokenSource: "ANTHROPIC_API_KEY", apiKeySource: "none" },
    { auth: "environment OAuth token", environmentToken: true },
    { auth: "environment OAuth token reported by the SDK", tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" },
    { auth: "saved OAuth with usage access disabled", usageAccess: false },
  ])("leaves the saved organization and credits out for $auth", (input) =>
    Effect.gen(function* () {
      const test = yield* makeScenario({ ...input, pauseAt: "capabilities" });
      const refresh = yield* test.refresh.pipe(Effect.forkChild);
      yield* Deferred.await(test.began);
      yield* Ref.set(test.organization, "org-b");
      yield* Deferred.succeed(test.resume, undefined);
      const snapshot = yield* Fiber.join(refresh);
      assert.strictEqual(snapshot?.auth.email, "a@example.com");
      assert.isUndefined(snapshot?.auth.workspaceId);
      assert.isUndefined(snapshot?.usageLimits?.resetCredits);
      assert.strictEqual(yield* Ref.get(test.creditReads), 0);
      if (input.usageAccess === false)
        assert.strictEqual(yield* Ref.get(test.organizationReads), 0);
      assert.deepStrictEqual(yield* Ref.get(test.models), ["model-a"]);
    }).pipe(Effect.provide(layerTest)),
  );
});
