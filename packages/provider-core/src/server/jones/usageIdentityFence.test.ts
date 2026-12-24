import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderHost from "../ProviderHost.ts";
import { makeManagedServerProvider } from "../managedProvider.ts";
import { nextIdentityEpoch, probeConfirmsAccount } from "./usageIdentityFence.ts";

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",
    executable: "npm",
    args: ["install", "-g", "@openai/codex@latest"],
    lockKey: "npm-global",
  },
} as const;

const pending: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const { message: _pendingMessage, ...pendingWithoutMessage } = pending;
const ready = (auth: ServerProvider["auth"]): ServerProvider => ({
  ...pendingWithoutMessage,
  version: "1.0.0",
  status: "ready",
  auth,
  checkedAt: "2026-04-10T00:00:01.000Z",
});
const verifiedAs = (email: string, workspaceId?: string): ServerProvider =>
  ready({ status: "authenticated", email, ...(workspaceId ? { workspaceId } : {}) });

const staleLimits = {
  checkedAt: "2026-04-10T00:00:30.000Z",
  windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 90 }],
} as const;

const freshLimits = {
  checkedAt: "2026-04-10T00:01:00.000Z",
  windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 12 }],
} as const;

// The first check waits for server startup, which never finishes here, so only the calls a test
// makes change the snapshot.
const layerHost = Layer.succeed(
  ProviderHost.ProviderHost,
  ProviderHost.ProviderHost.of({
    compatibility: () => Effect.undefined,
    paths: {
      cwd: process.cwd(),
      baseDir: "/t3",
      stateDir: "/t3/userdata",
      providerStatusCacheDir: "/t3/caches",
      attachmentsDir: "/t3/userdata/attachments",
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(false),
    awaitServerReady: Effect.never,
    resolveAttachmentPath: () => null,
    credentials: () => Effect.die("unused"),
  }),
);

interface Probe {
  readonly usageLimits: ServerProvider["usageLimits"];
  readonly auth?: { readonly email?: string; readonly workspaceId?: string };
  readonly onCommit?: Effect.Effect<void>;
}

/**
 * Starts a usage probe that stays in flight, publishes `newer` as a full provider check while it
 * is, then lets the probe finish with `result`.
 */
const probeOverlappingCheck = (input: { readonly newer: ServerProvider; readonly result: Probe }) =>
  Effect.gen(function* () {
    const probeStarted = yield* Deferred.make<void>();
    const releaseProbe = yield* Deferred.make<void>();
    const provider = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
      resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
      getSettings: Effect.succeed({ enabled: true }),
      streamSettings: Stream.empty,
      haveSettingsChanged: () => false,
      initialSnapshot: () => Effect.succeed(pending),
      checkProvider: Effect.succeed(input.newer),
      checkUsageLimits: Deferred.succeed(probeStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseProbe)),
        Effect.as(input.result),
      ),
      refreshOnInterval: false,
    });
    const usage = yield* provider.refreshUsage!().pipe(Effect.forkChild);
    yield* Deferred.await(probeStarted);
    yield* provider.refresh;
    yield* Deferred.succeed(releaseProbe, undefined);
    yield* Fiber.join(usage);
    return yield* provider.getSnapshot;
  }).pipe(Effect.scoped, Effect.provide(layerHost));

describe("usage identity fence", () => {
  it("counts an epoch only when the account identity differs", () => {
    const known = { auth: { email: "A@Example.com", workspaceId: "ws-a" } };
    assert.strictEqual(
      nextIdentityEpoch(3, known, { auth: { ...known.auth, email: "a@example.com" } }),
      3,
    );
    assert.strictEqual(
      nextIdentityEpoch(3, known, { auth: { email: "b@example.com", workspaceId: "ws-a" } }),
      4,
    );
    // Learning a field that was unknown, or losing one, is a change as well.
    assert.strictEqual(nextIdentityEpoch(0, { auth: {} }, known), 1);
    assert.strictEqual(nextIdentityEpoch(0, known, { auth: { email: "a@example.com" } }), 1);
  });

  it("confirms only a probe that names every field the current account knows", () => {
    const current = { email: "a@example.com", workspaceId: "ws-a" };
    assert.isTrue(probeConfirmsAccount(current, { email: "A@example.com", workspaceId: "ws-a" }));
    assert.isFalse(probeConfirmsAccount(current, undefined));
    assert.isFalse(probeConfirmsAccount(current, {}));
    assert.isFalse(probeConfirmsAccount(current, { email: "a@example.com" }));
    assert.isFalse(probeConfirmsAccount(current, { email: "b@example.com", workspaceId: "ws-a" }));
    assert.isFalse(probeConfirmsAccount(current, { email: "a@example.com", workspaceId: "ws-b" }));
    // A current account with no known identity has nothing to match against.
    assert.isFalse(probeConfirmsAccount({}, { email: "a@example.com" }));
    assert.isTrue(
      probeConfirmsAccount(
        { email: "a@example.com" },
        { email: "a@example.com", workspaceId: "ws-a" },
      ),
    );
  });

  it.effect("drops a probe that began before a newer snapshot verified another account", () =>
    Effect.gen(function* () {
      const final = yield* probeOverlappingCheck({
        newer: verifiedAs("new@example.com"),
        result: { usageLimits: staleLimits, auth: { email: "old@example.com" } },
      });
      assert.strictEqual(final.auth.email, "new@example.com");
      assert.isUndefined(final.usageLimits);
    }),
  );

  it.effect("drops a probe without identity once a newer snapshot verified an account", () =>
    Effect.gen(function* () {
      const final = yield* probeOverlappingCheck({
        newer: verifiedAs("new@example.com"),
        result: { usageLimits: staleLimits },
      });
      assert.strictEqual(final.auth.email, "new@example.com");
      assert.isUndefined(final.usageLimits);
    }),
  );

  it.effect("drops a probe that names only some of the newer account's identity", () =>
    Effect.gen(function* () {
      const final = yield* probeOverlappingCheck({
        newer: verifiedAs("new@example.com", "ws-new"),
        result: { usageLimits: staleLimits, auth: { email: "new@example.com" } },
      });
      assert.isUndefined(final.usageLimits);
      assert.strictEqual(final.auth.workspaceId, "ws-new");
    }),
  );

  it.effect("publishes a probe that confirms the newer snapshot's account", () =>
    Effect.gen(function* () {
      const final = yield* probeOverlappingCheck({
        newer: verifiedAs("new@example.com"),
        result: { usageLimits: freshLimits, auth: { email: "NEW@example.com" } },
      });
      assert.strictEqual(final.auth.email, "new@example.com");
      assert.deepStrictEqual(final.usageLimits, freshLimits);
    }),
  );

  it.effect("still lets a probe fill in an identity nothing newer has named", () =>
    Effect.gen(function* () {
      const final = yield* probeOverlappingCheck({
        // The overlapping check leaves the account unnamed, so nothing newer supersedes the probe.
        newer: ready({ status: "authenticated" }),
        result: { usageLimits: freshLimits, auth: { email: "a@example.com" } },
      });
      assert.strictEqual(final.auth.email, "a@example.com");
      assert.deepStrictEqual(final.usageLimits, freshLimits);
    }),
  );

  it.effect("keeps the account and limits a usage refresh published during a full check", () =>
    Effect.gen(function* () {
      const a = { ...verifiedAs("a@example.com", "ws-a"), usageLimits: staleLimits };
      const b = verifiedAs("b@example.com", "ws-b");
      const checkStarted = yield* Deferred.make<void>();
      const finishCheck = yield* Deferred.make<void>();
      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.void,
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(a),
        checkProvider: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishCheck)),
          Effect.as(a),
        ),
        checkUsageLimits: Effect.succeed({ auth: b.auth, usageLimits: freshLimits }),
        refreshOnInterval: false,
      });

      const fullCheck = yield* provider.refresh.pipe(Effect.forkChild);
      yield* Deferred.await(checkStarted);
      yield* provider.refreshUsage!();
      const published = yield* provider.getSnapshot;
      assert.deepStrictEqual(published.auth, b.auth);
      assert.deepStrictEqual(published.usageLimits, freshLimits);
      yield* Deferred.succeed(finishCheck, undefined);
      assert.strictEqual(yield* Fiber.join(fullCheck), published);
      assert.strictEqual(yield* provider.getSnapshot, published);
    }).pipe(Effect.scoped, Effect.provide(layerHost)),
  );

  it.effect("allows sequential full checks to verify a different account with its own limits", () =>
    Effect.gen(function* () {
      const a = { ...verifiedAs("a@example.com", "ws-a"), usageLimits: freshLimits };
      const b = { ...verifiedAs("b@example.com", "ws-b"), usageLimits: staleLimits };
      const currentAccount = yield* Ref.make<ServerProvider>(a);
      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.void,
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(pending),
        checkProvider: Ref.get(currentAccount),
        refreshOnInterval: false,
      });

      assert.deepStrictEqual(yield* provider.refresh, a);
      yield* Ref.set(currentAccount, b);
      assert.deepStrictEqual(yield* provider.refresh, b);
      assert.deepStrictEqual(yield* provider.getSnapshot, b);
    }).pipe(Effect.scoped, Effect.provide(layerHost)),
  );

  it.effect.each([
    { name: "an API key", type: "apiKey", nextScope: null },
    { name: "an environment token with the same plan", type: "pro", nextScope: null },
    { name: "revoked usage access", type: "pro", nextScope: null, needsUsageAccess: true },
  ])("clears saved OAuth usage after switching to $name", ({ type, nextScope, needsUsageAccess }) =>
    Effect.gen(function* () {
      const oauth = {
        snapshot: {
          ...ready({
            status: "authenticated",
            type: "pro",
            email: "a@example.com",
            workspaceId: "ws-a",
          }),
          usageLimits: { ...freshLimits, resetCredits: { availableCount: 2 } },
        },
        usageScope: "saved-a",
      };
      const failed = {
        checkedAt: "2026-04-10T00:02:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
        ...(needsUsageAccess ? { needsUsageAccess: true as const } : {}),
      } as const;
      const changed = {
        snapshot: {
          ...ready({ status: "authenticated", type, email: "a@example.com" }),
          usageLimits: failed,
        },
        usageScope: nextScope,
      };
      const check = yield* Ref.make<typeof oauth | typeof changed>(oauth);
      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.void,
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(pending),
        checkProvider: Ref.get(check),
        refreshOnInterval: false,
      });
      assert.strictEqual((yield* provider.refresh).usageLimits?.resetCredits?.availableCount, 2);
      yield* Ref.set(check, changed);
      const refreshed = yield* provider.refresh;
      assert.isUndefined(refreshed.auth.workspaceId);
      assert.deepStrictEqual(refreshed.usageLimits, failed);
    }).pipe(Effect.scoped, Effect.provide(layerHost)),
  );

  it.effect("does not retain usage when sign-out crosses a same-account usage update", () =>
    Effect.gen(function* () {
      const signedIn = {
        ...verifiedAs("a@example.com", "ws-a"),
        usageLimits: { ...staleLimits, resetCredits: { availableCount: 2 } },
      };
      const signedOut = ready({ status: "unauthenticated" });
      const checking = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
        getSettings: Effect.void,
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(signedIn),
        checkProvider: Deferred.succeed(checking, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as(signedOut),
        ),
        checkUsageLimits: Effect.succeed({ auth: signedIn.auth, usageLimits: freshLimits }),
        refreshOnInterval: false,
      });
      const check = yield* provider.refresh.pipe(Effect.forkChild);
      yield* Deferred.await(checking);
      yield* provider.refreshUsage!();
      assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, freshLimits);
      yield* Deferred.succeed(finish, undefined);
      assert.deepStrictEqual(yield* Fiber.join(check), signedOut);
      yield* provider.applyUsageLimits({ ...freshLimits, complete: true });
      assert.deepStrictEqual(yield* provider.getSnapshot, signedOut);
    }).pipe(Effect.scoped, Effect.provide(layerHost)),
  );

  it.effect("drops a usage probe's deferred writes if its account was superseded", () =>
    Effect.gen(function* () {
      const wrote = yield* Ref.make(false);
      const final = yield* probeOverlappingCheck({
        newer: verifiedAs("b@example.com", "shared-ws"),
        result: {
          usageLimits: staleLimits,
          auth: { email: "a@example.com", workspaceId: "shared-ws" },
          onCommit: Ref.set(wrote, true),
        },
      });
      assert.strictEqual(final.auth.email, "b@example.com");
      assert.isFalse(yield* Ref.get(wrote));
    }),
  );
});
