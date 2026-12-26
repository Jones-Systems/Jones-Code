/* oxlint-disable t3code/no-mock-soup-in-tests -- The phone's native modules and the relay's network client are replaced; the sign-out and push registration code is real. */
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const phone = vi.hoisted(() => ({
  user: null as { id: string } | null,
  signOutFromSheet: () => {},
  signIn: () => {},
  alerts: [] as string[],
  pushesOn: false,
  permission: Promise.resolve(),
  permissionAsks: 0,
  /** When the native sign-out gets to run; it ends the session of whoever is signed in by then. */
  nativeSignOut: Promise.resolve(),
  /** Clerk's answers for a relay token, by account; one that is missing answers at once. */
  tokenAnswers: new Map<string, Promise<void>>(),
  tokenAsks: 0,
  /** Apple's answer for a push token, which comes only online. */
  pushToken: Promise.resolve("push-token"),
}));
const relay = vi.hoisted(() => ({
  devices: new Set<string>(),
  /** The push token of the last registration, which alerts need. */
  pushToken: undefined as string | undefined,
  servers: new Set<string>(),
  storageFails: false,
  registering: false,
  /** While true the relay takes no registration. */
  down: false,
  beforeRegister: Promise.resolve(),
  beforeUnregister: Promise.resolve(),
}));

/** The relay as the account's row for this device sees it. */
const relayClient = {
  registerDevice: (input: { clerkToken: string; payload: { pushToken?: string } }) =>
    Effect.suspend(() => {
      relay.registering = true;
      if (relay.down) return Effect.fail("The relay is down.");
      return Effect.promise(async () => {
        await relay.beforeRegister;
        relay.devices.add(input.clerkToken);
        relay.pushToken = input.payload.pushToken;
      });
    }),
  unregisterDevice: ({ clerkToken }: { clerkToken: string }) =>
    Effect.promise(() => relay.beforeUnregister).pipe(
      Effect.tap(() => Effect.sync(() => relay.devices.delete(clerkToken))),
    ),
  getAgentActivitySnapshot: () => Effect.succeed({ aggregate: null }),
  resetTokenCache: Effect.void,
} as unknown as ManagedRelay.ManagedRelayClient["Service"];

vi.mock("app-t3clerk", () => ({
  T3Clerk: class {
    configure = async () => {};
    getUser = () => phone.user ?? undefined;
    // Answers for whoever is signed in by then.
    getToken = async () => {
      phone.tokenAsks++;
      await phone.tokenAnswers.get(phone.user?.id ?? "nobody");
      return phone.user === null ? undefined : `token-of-${phone.user.id}`;
    };
    signOut = async () => {
      await phone.nativeSignOut;
      phone.user = null;
    };
    presentAccount = (_page: unknown, onSignedIn: () => void, onSignedOut: () => void) => {
      phone.signIn = onSignedIn;
      // The native sheet calls back once the session is already gone.
      phone.signOutFromSheet = () => {
        phone.user = null;
        onSignedOut();
      };
    };
  },
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../ui/uikit.ts", () => ({
  showAlert: async (title: string) => void phone.alerts.push(title),
}));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../cloud/config.ts", () => ({
  CLERK_PUBLISHABLE_KEY: "key",
  CLERK_RELAY_JWT_TEMPLATE: "relay",
}));
vi.mock("../../connection/backgroundActivity.ts", () => ({
  loadDeviceId: () => "phone",
  loadOrCreateDeviceId: () => "phone",
}));
vi.mock("../../connection/runtime.ts", () => {
  const runtime = Atom.runtime(Layer.succeed(ManagedRelay.ManagedRelayClient, relayClient));
  return { connectionAtomRuntime: runtime, relayAtomRuntime: runtime };
});
vi.mock("../../platform/deviceSignals.ts", () => ({ onAppStateChange: () => () => {} }));
vi.mock("../../platform/startupTrace.ts", () => ({ markStartupPhase: () => {} }));
vi.mock("../../platform/native.ts", () => ({
  t3Platform: () => ({
    getAppBuild: () => ({
      apsEnvironment: "production",
      systemVersion: "26.0",
      deviceName: "Phone",
      bundleId: "app",
      version: "1",
    }),
    getNotificationPermission: async () => {
      phone.permissionAsks++;
      await phone.permission;
      return "granted";
    },
    registerForPushNotifications: async () => {
      phone.pushesOn = true;
      return phone.pushToken;
    },
    unregisterForPushNotifications: () => {
      phone.pushesOn = false;
    },
    setLiveActivityPushTokenListener: () => {},
    endAllAgentLiveActivities: async () => {},
  }),
}));
vi.mock("../../state/preferences.ts", () => ({
  loadPreferences: async () => {},
  readPreferences: () => ({}),
}));
vi.mock("../../state/server.ts", () => ({ serverEnvironment: {} }));
vi.mock("../../state/registry.ts", async () => {
  const AtomRegistry = await import("effect/reactivity/AtomRegistry");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../state/relaySessionRestore.ts", () => ({
  forgetRelayAccount: () => {},
  rememberRelayAccount: () => {},
}));
vi.mock("../../widgets/agentActivityWidget.ts", () => ({ publishAgentActivityWidget: () => {} }));
vi.mock("../../state/environments.ts", () => ({
  environmentCatalog: {
    catalogValueAtom: Atom.make({ entries: new Map() }),
    removeRelayEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
      label: "remove",
      execute: () =>
        Effect.suspend(() => {
          if (relay.storageFails) return Effect.fail("The disk is full.");
          relay.servers.clear();
          return Effect.void;
        }),
    }),
  },
}));

const { cloudAccountAtom, presentCloudAccount } = await import("../../state/cloud.ts");
const { pushRegistrationAtom, refreshPushRegistration, updateLiveActivityRegistrationPreference } =
  await import("../../features/notifications/pushRegistration.ts");
const { appAtomRegistry } = await import("../../state/registry.ts");

const account = () => appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;
const signIn = (id: string) => {
  phone.user = { id };
  phone.signIn();
};

beforeEach(async () => {
  relay.devices.clear();
  relay.servers = new Set(["server-of-ada"]);
  relay.storageFails = false;
  relay.down = false;
  relay.beforeRegister = Promise.resolve();
  relay.beforeUnregister = Promise.resolve();
  phone.alerts.length = 0;
  phone.tokenAnswers.clear();
  phone.permission = Promise.resolve();
  phone.nativeSignOut = Promise.resolve();
  phone.pushToken = Promise.resolve("push-token");
  await presentCloudAccount({} as never);
  signIn("ada");
  await refreshPushRegistration();
});

it("stops the relay's pushes for an account that signs out on the account sheet", async () => {
  expect([...relay.devices]).toEqual(["token-of-ada"]);

  phone.signOutFromSheet();

  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
  expect(account()).toBeNull();
  expect(phone.alerts).toEqual([]);
});

it("does not leave this phone registered by a registration still running at sign-out", async () => {
  phone.signOutFromSheet();
  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));

  const answer = Promise.withResolvers<void>();
  relay.beforeRegister = answer.promise;
  relay.registering = false;
  relay.servers = new Set(["server-of-ada"]);
  signIn("ada");
  const registering = refreshPushRegistration();
  await vi.waitFor(() => expect(relay.registering).toBe(true));
  phone.signOutFromSheet();
  await vi.waitFor(() => expect([...relay.servers]).toEqual([]));
  answer.resolve();
  await registering;

  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
});

it("says so when the account's servers could not be removed from this phone", async () => {
  relay.storageFails = true;

  phone.signOutFromSheet();

  await vi.waitFor(() => expect(phone.alerts).toEqual(["Sign-out did not finish"]));
  expect([...relay.devices]).toEqual([]);
  expect([...relay.servers]).toEqual(["server-of-ada"]);
});

it("keeps the session of an account that signs in before the last one is cleaned up", async () => {
  phone.signOutFromSheet();
  signIn("bob");
  await refreshPushRegistration();

  await vi.waitFor(() => expect([...relay.devices]).toEqual(["token-of-bob"]));
  expect(account()).toBe("bob");
  expect(phone.user).toEqual({ id: "bob" });
});

it("removes the account that left, although Clerk answers only once the next one is in", async () => {
  const late = Promise.withResolvers<void>();
  phone.tokenAnswers.set("nobody", late.promise);

  phone.signOutFromSheet();
  signIn("bob");
  await refreshPushRegistration();
  late.resolve();

  await vi.waitFor(() => expect([...relay.servers]).toEqual([]));
  await vi.waitFor(() => expect([...relay.devices]).toEqual(["token-of-bob"]));
});

it("registers and removes the next account while the last one's sign-in does not answer", async () => {
  phone.signOutFromSheet();
  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
  const late = Promise.withResolvers<void>();
  phone.tokenAnswers.set("ada", late.promise);
  phone.tokenAsks = 0;
  signIn("ada");
  await vi.waitFor(() => expect(phone.tokenAsks).toBe(1));
  phone.signOutFromSheet();

  signIn("bob");
  await vi.waitFor(() => expect([...relay.devices]).toEqual(["token-of-bob"]));
  late.resolve();
  phone.signOutFromSheet();

  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
});

it("turns pushes off on the phone when the relay does not answer", async () => {
  expect(phone.pushesOn).toBe(true);
  const answer = Promise.withResolvers<void>();
  relay.beforeUnregister = answer.promise;

  phone.signOutFromSheet();

  await vi.waitFor(() => expect([...relay.servers]).toEqual([]));
  expect(phone.pushesOn).toBe(false);
  expect(account()).toBeNull();
  answer.resolve();
  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
});

it("keeps pushes off when a permission check answers after the sign-out", async () => {
  const permission = Promise.withResolvers<void>();
  phone.permission = permission.promise;
  phone.permissionAsks = 0;
  const refreshing = refreshPushRegistration();
  await vi.waitFor(() => expect(phone.permissionAsks).toBe(1));

  phone.signOutFromSheet();
  expect(phone.pushesOn).toBe(false);
  permission.resolve();
  await refreshing;
  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));

  expect(phone.pushesOn).toBe(false);
});

it("removes the device of a sign-out while a permission check does not answer", async () => {
  phone.permission = new Promise(() => {});
  phone.permissionAsks = 0;
  void refreshPushRegistration();
  await vi.waitFor(() => expect(phone.permissionAsks).toBe(1));

  phone.signOutFromSheet();

  await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
});

it("keeps an account registered that signs out and in while its changes still wait", async () => {
  const answer = Promise.withResolvers<void>();
  relay.beforeRegister = answer.promise;
  relay.registering = false;
  const changes = [updateLiveActivityRegistrationPreference(false)];
  await vi.waitFor(() => expect(relay.registering).toBe(true));
  changes.push(updateLiveActivityRegistrationPreference(true));

  phone.signOutFromSheet();
  signIn("ada");
  const registering = refreshPushRegistration();
  answer.resolve();
  await Promise.all([...changes, registering]);

  expect(appAtomRegistry.get(pushRegistrationAtom).status).toBe("registered");
  expect([...relay.devices]).toEqual(["token-of-ada"]);
});

it("does not sign the next account out when the phone gets to an old sign-out late", async () => {
  const late = Promise.withResolvers<void>();
  phone.nativeSignOut = late.promise;
  phone.signOutFromSheet();

  signIn("bob");
  late.resolve();
  await refreshPushRegistration();

  expect(phone.user).toEqual({ id: "bob" });
});

it("sends the relay a push token that Apple answers late, but not after a sign-out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    phone.signOutFromSheet();
    await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
    const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()] as const;
    phone.pushToken = answers[0].promise;
    signIn("bob");
    await vi.advanceTimersByTimeAsync(20_000);
    expect([...relay.devices]).toEqual(["token-of-bob"]);
    expect(relay.pushToken).toBeUndefined();

    answers[0].resolve("late-token");
    await vi.waitFor(() => expect(relay.pushToken).toBe("late-token"));
    expect(appAtomRegistry.get(pushRegistrationAtom).withPushToken).toBe(true);

    phone.pushToken = answers[1].promise;
    void refreshPushRegistration();
    await vi.advanceTimersByTimeAsync(20_000);
    phone.signOutFromSheet();
    await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
    answers[1].resolve("later-token");
    await vi.advanceTimersByTimeAsync(20_000);
    expect([...relay.devices]).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("sends a late push token again when the relay did not take it, until a sign-out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const signsOut of [false, true]) {
      phone.signOutFromSheet();
      await vi.waitFor(() => expect([...relay.devices]).toEqual([]));
      const late = Promise.withResolvers<string>();
      phone.pushToken = late.promise;
      signIn("bob");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(relay.pushToken).toBeUndefined();

      relay.down = true;
      relay.registering = false;
      late.resolve("late-token");
      await vi.waitFor(() => expect(relay.registering).toBe(true));
      if (signsOut) phone.signOutFromSheet();
      relay.down = false;
      await vi.advanceTimersByTimeAsync(20_000);

      expect(relay.pushToken).toBe(signsOut ? undefined : "late-token");
      expect(appAtomRegistry.get(pushRegistrationAtom)).toEqual(
        signsOut
          ? { status: "unknown", withPushToken: false }
          : { status: "registered", withPushToken: true },
      );
    }
  } finally {
    vi.useRealTimers();
  }
});
