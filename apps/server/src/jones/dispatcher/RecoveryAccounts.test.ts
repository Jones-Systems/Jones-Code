import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as Providers from "../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { registerFamilyAdapter } from "../accountRouting/accountObservation.ts";
import * as RecoveryAccounts from "./RecoveryAccounts.ts";

const DAY_MS = 86_400_000;
const projectId = ProjectId.make("recovery-accounts-project");
const driver = ProviderDriverKind.make("codex");
const failed = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex_other");
const previous: ModelSelection = {
  instanceId: failed,
  model: "gpt-test",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const models: ServerProvider["models"] = [
  {
    slug: previous.model,
    name: "Fixture",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Effort",
          type: "select",
          options: [{ id: "high", label: "High" }],
        },
      ],
    }),
  },
];

interface Account {
  readonly id: ProviderInstanceId;
  readonly enabled?: boolean;
  /** Whether a fresh native check of the account succeeds. */
  readonly verified?: boolean;
  readonly signedOut?: boolean;
}

const snapshotOf = ({ id, enabled = true, signedOut = false }: Account): ServerProvider => ({
  instanceId: id,
  driver,
  status: "ready",
  enabled,
  installed: true,
  auth: { status: signedOut ? "unauthenticated" : "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  version: "1.0.0",
  models,
  slashCommands: [],
  skills: [],
});

const instanceOf = (account: Account): ProviderInstance => {
  const instance = {
    instanceId: account.id,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: `codex:${account.id}` },
    displayName: undefined,
    enabled: account.enabled ?? true,
    snapshot: { getSnapshot: Effect.succeed(snapshotOf(account)) },
    orchestrationAdapter: {},
    textGeneration: {},
  } as unknown as ProviderInstance;
  registerFamilyAdapter(instance.orchestrationAdapter, {
    driverKind: driver,
    observe: () =>
      Effect.succeed(
        account.verified === false
          ? undefined
          : {
              accountIdentity: `${account.id}-identity`,
              models,
              allowance: () => ({
                status: "eligible" as const,
                weekly: [{ usedPercent: 10, resetsAt: 3 * DAY_MS, durationMs: 7 * DAY_MS }],
              }),
            },
      ),
  });
  return instance;
};

/** `routed` accounts can be checked by account routing. Without it only the catalog can answer. */
const layerFor = (accounts: ReadonlyArray<Account>, routed: boolean) => {
  const instances = accounts.map(instanceOf);
  const find = (id: ProviderInstanceId) => instances.find(({ instanceId }) => instanceId === id);
  return RecoveryAccounts.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Providers.layer(accounts.map(snapshotOf)),
        routed
          ? Layer.succeed(ProviderInstanceRegistry, {
              getInstance: (id) => Effect.succeed(find(id)),
              getCatalogSource: find,
              listInstances: Effect.succeed(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            })
          : Layer.empty,
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            accounts.map(({ id, enabled = true }) => [id, { driver, enabled }]),
          ),
        }),
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) => ({
            ...store,
            get: () =>
              Effect.succeedSome({
                projectId,
                workspaceRoot: process.cwd(),
              } as ProjectStore.ProjectRow),
          })),
        ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
        Layer.succeed(
          ManagedProjectFolders,
          ManagedProjectFolders.of({
            scratchRoot: Effect.succeedNone,
            settledScratchRoot: Effect.succeedNone,
            ensureScratchProject: Effect.succeed({ projectId }),
            isScratchProject: () => Effect.succeed(false),
            folderForThread: () => Effect.succeedNone,
            namedProjectsRoot: "/fixture",
            createNamedProject: () => Effect.succeed({ projectId, workspaceRoot: "/fixture" }),
          }),
        ),
        NodeServices.layer,
      ),
    ),
  );
};

const select = (refused: ReadonlyArray<ProviderInstanceId>) =>
  Effect.flatMap(RecoveryAccounts.RecoveryAccounts, (accounts) =>
    accounts.select({ projectId, runtimeMode: "full-access", previous, refused }),
  );
const onOther = { ...previous, instanceId: other };

describe("accounts for a failed Dispatcher", () => {
  it.effect.each([
    {
      name: "keeps the account when the failure was not about it",
      accounts: [{ id: failed }, { id: other }],
      refused: [],
      expected: previous,
    },
    {
      name: "moves to another account with the same model and options",
      accounts: [{ id: failed }, { id: other }],
      refused: [failed],
      expected: onOther,
    },
    {
      name: "never uses a disabled account",
      accounts: [
        { id: failed, verified: false },
        { id: other, enabled: false },
      ],
      refused: [failed],
      expected: null,
    },
    {
      name: "returns to the refused account only once a fresh check passes",
      accounts: [{ id: failed }, { id: other, verified: false }],
      refused: [failed],
      expected: previous,
    },
    {
      name: "waits while no account passes a fresh check",
      accounts: [
        { id: failed, verified: false },
        { id: other, verified: false },
      ],
      refused: [failed, other],
      expected: null,
    },
  ])("$name", ({ accounts, refused, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* select(refused), expected);
    }).pipe(Effect.provide(layerFor(accounts, true))),
  );

  it.effect.each([
    { name: "uses a refreshed account", account: { id: failed }, expected: previous },
    {
      name: "waits for a signed-out account",
      account: { id: failed, signedOut: true },
      expected: null,
    },
  ])("$name when account routing cannot check it", ({ account, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* select([failed]), expected);
    }).pipe(Effect.provide(layerFor([account], false))),
  );
});

describe("account failures", () => {
  const failure = (
    message: string,
    change: Partial<OrchestrationV2ProviderFailure> = {},
  ): OrchestrationV2ProviderFailure => ({
    class: "provider_error",
    message,
    code: null,
    retryable: false,
    ...change,
  });

  it.each([
    [
      failure(
        "Your access token could not be refreshed because your refresh token was already used.",
      ),
      true,
    ],
    [failure("Please log in again."), true],
    [failure("The provider stopped", { code: "unauthorized" }), true],
    [failure("The provider stopped", { class: "usage_limit" }), true],
    [failure("The provider stopped"), false],
    [failure("The context window is 200000 tokens"), false],
    [failure("Remove the access token setting", { class: "validation_error" }), false],
    [null, false],
  ])("reads %j as an account failure: %s", (value, expected) => {
    expect(RecoveryAccounts.isAccountFailure(value)).toBe(expected);
  });
});
