import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { WriterSecrets } from "../src/deploymentConfig.ts";
import { cacheName } from "../src/resources.ts";
import {
  adoptsExistingResources,
  axiomEnabled,
  baseNameForStack,
  derivedConfig,
  refuseLocalRegistryFallback,
  resolveDeploymentProfile,
  stateReadArguments,
  workerMode,
} from "./deploymentProfile.ts";

const accountId = "0123456789abcdef0123456789abcdef";
const jones = { JONES_TASK_CACHE_PROFILE: "jones", CLOUDFLARE_ACCOUNT_ID: accountId };

it("keeps the upstream deployment unchanged by default", () => {
  expect(resolveDeploymentProfile({})).toEqual({
    mode: "upstream",
    stackName: "T3TaskCache",
    baseName: "t3-task-cache",
    adoptExisting: true,
    stateStore: undefined,
    axiom: true,
  });
  expect(resolveDeploymentProfile({ JONES_TASK_CACHE_PROFILE: "upstream" }).mode).toBe("upstream");
  expect(resolveDeploymentProfile({ TASK_CACHE_DISABLE_AXIOM: "1" }).axiom).toBe(false);
  // Upstream finds its Axiom credentials through its Alchemy profile, not these variables.
  expect(resolveDeploymentProfile({ AXIOM_TOKEN: "" }).axiom).toBe(true);
});

it("gives the Jones deployment its own stack, names, state store and no adoption", () => {
  expect(resolveDeploymentProfile({ ...jones, AXIOM_TOKEN: "xaat-1" })).toEqual({
    mode: "jones",
    stackName: "JonesTaskCache",
    baseName: "jones-task-cache",
    adoptExisting: false,
    stateStore: { accountId, workerName: "jones-task-cache-state" },
    axiom: true,
  });
});

it("rejects a Jones deployment without an explicit account or with an unknown profile", () => {
  for (const CLOUDFLARE_ACCOUNT_ID of [undefined, "", "abc", `${accountId}0`, "G".repeat(32)])
    expect(() =>
      resolveDeploymentProfile({ JONES_TASK_CACHE_PROFILE: "jones", CLOUDFLARE_ACCOUNT_ID }),
    ).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  expect(() => resolveDeploymentProfile({ JONES_TASK_CACHE_PROFILE: "staging" })).toThrow(
    /JONES_TASK_CACHE_PROFILE/,
  );
});

it("makes Axiom optional with one decision", () => {
  const axiom = (env: Record<string, string | undefined>) =>
    resolveDeploymentProfile({ ...jones, ...env }).axiom;
  expect(axiom({})).toBe(false);
  expect(axiom({ AXIOM_TOKEN: "   " })).toBe(false);
  expect(axiom({ AXIOM_TOKEN: "xaat-1" })).toBe(true);
  expect(axiom({ AXIOM_API_KEY: "xapt-1" })).toBe(true);
  expect(axiom({ AXIOM_TOKEN: "xaat-1", TASK_CACHE_DISABLE_AXIOM: "1" })).toBe(false);
  expect(axiom({ AXIOM_TOKEN: "xaat-1", TASK_CACHE_DISABLE_AXIOM: "true" })).toBe(false);
  expect(axiom({ AXIOM_TOKEN: "xaat-1", TASK_CACHE_DISABLE_AXIOM: "0" })).toBe(true);
});

it("selects names and adoption from the stack name alone", () => {
  expect(baseNameForStack("JonesTaskCache")).toBe("jones-task-cache");
  expect(baseNameForStack("T3TaskCache")).toBe("t3-task-cache");
  expect(adoptsExistingResources("JonesTaskCache")).toBe(false);
  expect(adoptsExistingResources("T3TaskCache")).toBe(true);
});

it.effect("names every Jones resource apart from the upstream ones", () =>
  Effect.gen(function* () {
    const named = (name: string, stage: string) =>
      cacheName.pipe(Effect.provideService(Alchemy.Stack, { name, stage } as never));
    expect(yield* named("JonesTaskCache", "prod")).toBe("jones-task-cache");
    expect(yield* named("JonesTaskCache", "pr-7")).toBe("jones-task-cache-pr-7");
    expect(yield* named("T3TaskCache", "prod")).toBe("t3-task-cache");
    expect(yield* named("T3TaskCache", "pr-7")).toBe("t3-task-cache-pr-7");
  }),
);

it.effect("reads the Worker decisions from the config the stack derives", () =>
  Effect.gen(function* () {
    const decisions = Effect.all({ axiom: axiomEnabled, mode: workerMode });
    const read = (
      profile: ReturnType<typeof resolveDeploymentProfile>,
      ambient: Record<string, unknown> = {},
    ) =>
      decisions.pipe(
        Effect.provide(
          Layer.provide(
            derivedConfig(profile),
            ConfigProvider.layer(ConfigProvider.fromUnknown(ambient)),
          ),
        ),
      );
    expect(yield* read(resolveDeploymentProfile({ ...jones }))).toEqual({
      axiom: false,
      mode: "jones",
    });
    expect(yield* read(resolveDeploymentProfile({ ...jones, AXIOM_TOKEN: "xaat-1" }))).toEqual({
      axiom: true,
      mode: "jones",
    });
    expect(yield* read(resolveDeploymentProfile({}))).toEqual({ axiom: true, mode: "upstream" });
    // A stray variable cannot turn Axiom on against the stack's decision.
    expect(
      yield* read(resolveDeploymentProfile({ ...jones }), {
        TASK_CACHE_AXIOM_ENABLED: "true",
        TASK_CACHE_PROFILE: "upstream",
      }),
    ).toEqual({ axiom: false, mode: "jones" });
    // An already-deployed Worker without the derived keys keeps upstream behavior.
    expect(
      yield* decisions.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
    ).toEqual({ axiom: true, mode: "upstream" });
  }),
);

it("points the writer CLI at the Jones state store, and leaves upstream arguments alone", () => {
  expect(stateReadArguments(resolveDeploymentProfile({}))).toEqual([
    "state",
    "read",
    "T3TaskCache/prod/output",
    "--backend",
    "cloudflare",
    "--no-input",
    "--log-level",
    "error",
  ]);
  expect(stateReadArguments(resolveDeploymentProfile({ ...jones }))).toEqual([
    "state",
    "read",
    "JonesTaskCache/prod/output",
    "--backend",
    "cloudflare",
    "--name",
    "jones-task-cache-state",
    "--no-input",
    "--log-level",
    "error",
  ]);
});

it.effect("refuses the local credential registry fallback in Jones mode only", () =>
  Effect.gen(function* () {
    const run = (env: Record<string, string>) =>
      refuseLocalRegistryFallback.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        Effect.flip,
        Effect.map((error) => error.message),
      );
    expect(yield* run({ JONES_TASK_CACHE_PROFILE: "jones" })).toMatch(/never reads ~\/\.config/);
    yield* refuseLocalRegistryFallback.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
    );
  }),
);

it.effect("does not let the upstream registry layer read ~/.config in Jones mode", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${home}/.config/t3-task-cache`, { recursive: true });
    yield* fs.writeFileString(`${home}/.config/t3-task-cache/writers.json`, '{"maria":"digest"}');
    yield* fs.writeFileString(
      `${home}/.config/t3-task-cache/readers.json`,
      '{"ci-reader":"digest"}',
    );
    const readKeys = Config.Redacted("DEVELOPER_KEYS").pipe(Effect.provide(WriterSecrets));
    const failure = yield* readKeys.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ HOME: home, JONES_TASK_CACHE_PROFILE: "jones" }),
        ),
      ),
      Effect.flip,
    );
    expect(failure).toMatchObject({
      _tag: "DeploymentProfileError",
      message: expect.stringMatching(/never reads ~\/\.config/),
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
