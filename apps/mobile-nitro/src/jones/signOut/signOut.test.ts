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
}));
const relay = vi.hoisted(() => ({
  devices: new Set<string>(),
  servers: new Set<string>(),
  storageFails: false,
  registering: false,
  beforeRegister: Promise.resolve(),
}));

/** The relay as the account's row for this device sees it. */
const relayClient = {
  registerDevice: ({ clerkToken }: { clerkToken: string }) =>
    Effect.promise(() => {
      relay.registering = true;
      return relay.beforeRegister;
    }).pipe(Effect.tap(() => Effect.sync(() => relay.devices.add(clerkToken)))),
  unregisterDevice: ({ clerkToken }: { clerkToken: string }) =>
    Effect.sync(() => relay.devices.delete(clerkToken)),
  getAgentActivitySnapshot: () => Effect.succeed({ aggregate: null }),
  resetTokenCache: Effect.void,
} as unknown as ManagedRelay.ManagedRelayClient["Service"];

vi.mock("app-t3clerk", () => ({
  T3Clerk: class {
    configure = async () => {};
    getUser = () => phone.user ?? undefined;
    getToken = async () => (phone.user === null ? undefined : `token-of-${phone.user.id}`);
    signOut = async () => {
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
    getNotificationPermission: async () => "granted",
    registerForPushNotifications: async () => "push-token",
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
const { refreshPushRegistration } =
  await import("../../features/notifications/pushRegistration.ts");
const { appAtomRegistry } = await import("../../state/registry.ts");

const account = () => appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;

beforeEach(async () => {
  relay.devices.clear();
  relay.servers = new Set(["server-of-ada"]);
  relay.storageFails = false;
  relay.beforeRegister = Promise.resolve();
  phone.alerts.length = 0;
  await presentCloudAccount({} as never);
  phone.user = { id: "ada" };
  phone.signIn();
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
  phone.user = { id: "ada" };
  phone.signIn();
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
  phone.user = { id: "bob" };
  phone.signIn();
  await refreshPushRegistration();

  await vi.waitFor(() => expect([...relay.devices]).toEqual(["token-of-bob"]));
  expect(account()).toBe("bob");
  expect(phone.user).toEqual({ id: "bob" });
});
