import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Notifications from "expo-notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { runtime } from "../../lib/runtime";
import type { AgentAwarenessRegistrationRecord } from "../../persistence/mobile-storage";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  refreshAgentAwarenessRegistration,
  setAgentAwarenessRelayTokenProvider,
} from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";
import { reconcileOrchestratorDraftSubmissions } from "../../jones/mobileOrchestrator/draftSubmission";

const relay = vi.hoisted(() => ({
  calls: [] as string[],
  /** The accounts that list this phone. An account's token is its name here. */
  devices: new Set<string>(),
  registered: Promise.resolve(),
  removed: Promise.resolve(),
}));
/** What iOS and Expo's native module keep. Once pushes are off, a token asked for never comes. */
const phone = vi.hoisted(() => ({
  pushesOn: false,
  online: true,
  alerts: [] as string[],
  permission: Promise.resolve(),
  tokenAsk: null as PromiseWithResolvers<string> | null,
  recordClearsThatFail: 0,
  askForToken: async (): Promise<string> => {
    phone.tokenAsk?.reject(new Error("E_PROMISE_REPLACED"));
    phone.pushesOn = true;
    const ask = (phone.tokenAsk = Promise.withResolvers<string>());
    if (phone.online) ask.resolve("apns-token");
    return ask.promise.finally(() => {
      if (phone.tokenAsk === ask) phone.tokenAsk = null;
    });
  },
}));

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.0.0", extra: {} } } }));
vi.mock("expo", () => ({
  requireNativeModule: () => ({ getDevicePushTokenAsync: phone.askForToken }),
}));
vi.mock("expo-notifications", () => {
  let shared: Promise<string> | null = null;
  return {
    addPushTokenListener: () => ({ remove: () => {} }),
    getDevicePushTokenAsync: vi.fn(async () => {
      shared ??= phone.askForToken().finally(() => (shared = null));
      return { type: "ios", data: await shared };
    }),
    getPermissionsAsync: vi.fn(async () => {
      await phone.permission;
      return { granted: true };
    }),
    unregisterForNotificationsAsync: async () => void (phone.pushesOn = false),
    dismissAllNotificationsAsync: async () => void (phone.alerts.length = 0),
  };
});
vi.mock("expo-crypto", () => ({}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-widgets", () => ({ addPushToStartTokenListener: () => ({ remove: () => {} }) }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios", Version: "18.0" },
}));
vi.mock("../../widgets/publishAgentActivityWidget", () => ({
  publishAgentActivityWidget: async () => {},
}));
vi.mock("../agent-awareness/agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: () => {},
  getAgentLiveActivities: () => [],
  startAgentLiveActivity: () => ({}),
}));
vi.mock("../agent-awareness/androidNotifications", () => ({
  clearAndroidAgentNotifications: () => {},
  configureAndroidAgentNotifications: () => {},
  supportsAndroidAgentNotifications: () => true,
}));
vi.mock("../../state/server", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return { environmentServerConfigsAtom: Atom.make(new Map()) };
});

vi.mock("../../lib/runtime", async () => {
  const { MobilePreferencesStore } = await import("../../persistence/mobile-preferences");
  const { MobileStorage } = await import("../../persistence/mobile-storage");
  let record: AgentAwarenessRegistrationRecord | null = null;
  return {
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The account service is plain async code that runs its Effects on the app's runtime.
    runtime: ManagedRuntime.make(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, {
          registerDevice: ({ clerkToken }: { readonly clerkToken: string }) =>
            Effect.promise(async () => {
              relay.calls.push(`add to ${clerkToken}`);
              await relay.registered;
              relay.devices.add(clerkToken);
            }),
          unregisterDevice: ({ clerkToken }: { readonly clerkToken: string }) =>
            Effect.promise(async () => {
              relay.calls.push(`remove from ${clerkToken}`);
              await relay.removed;
              relay.devices.delete(clerkToken);
            }),
          resetTokenCache: Effect.sync(() => void relay.calls.push("forget relay tokens")),
        } as unknown as ManagedRelay.ManagedRelayClient["Service"]),
        Layer.succeed(MobileStorage, {
          loadAgentAwarenessDeviceId: Effect.succeed("phone"),
          loadOrCreateAgentAwarenessDeviceId: Effect.succeed("phone"),
          loadAgentAwarenessRegistrationRecord: Effect.sync(() => record),
          saveAgentAwarenessRegistrationRecord: (next: AgentAwarenessRegistrationRecord) =>
            Effect.sync(() => void (record = next)),
          clearAgentAwarenessRegistrationRecord: Effect.suspend(() => {
            if (phone.recordClearsThatFail-- > 0) return Effect.fail("The disk is full.");
            record = null;
            return Effect.void;
          }),
        } as unknown as (typeof MobileStorage)["Service"]),
        Layer.succeed(MobilePreferencesStore, {
          load: Effect.succeed({ liveActivitiesEnabled: false }),
        } as unknown as (typeof MobilePreferencesStore)["Service"]),
      ),
    ),
  };
});

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", async () => {
  const { createRuntimeCommand } = await import("@t3tools/client-runtime/state/runtime");
  const Atom = await import("effect/reactivity/Atom");
  return {
    removeCloudEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
      label: "remove",
      execute: () => Effect.void,
    }),
  };
});
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../jones/mobileOrchestrator/draftSubmission", () => ({
  reconcileOrchestratorDraftSubmissions: vi.fn(async () => undefined),
}));
vi.mock("../../state/thread-outbox", () => ({
  threadOutboxManager: { load: vi.fn(async () => true) },
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: "https://relay.example.test" },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock(import("../agent-awareness/remoteRegistration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    setAgentAwarenessRelayTokenProvider: vi.fn(actual.setAgentAwarenessRelayTokenProvider),
  };
});

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

/** Clerk drops its session together with its user, then tells its listeners. */
function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null as unknown,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (userId: string | null, token: Promise<unknown> = Promise.resolve()) => {
    const user = userId === null ? null : { id: userId };
    clerk.session = user && { user, getToken: () => token.then(() => userId) };
    for (const listener of listeners) listener({ user });
  };
  return { clerk: clerk as unknown as Parameters<typeof cloudAccountService.attach>[0], emit };
}

beforeEach(() => {
  vi.stubGlobal("__DEV__", false);
});

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    expect(reconcileOrchestratorDraftSubmissions).toHaveBeenCalledExactlyOnceWith(true);
    expect(reconcileOrchestratorDraftSubmissions).toHaveBeenCalledAfter(
      vi.mocked(restoreCloudComposerDrafts),
    );
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });
});

describe("leaving an account", () => {
  const attach = () => {
    const { clerk, emit } = fakeClerk();
    const detach = cloudAccountService.attach(clerk);
    return { emit, [Symbol.dispose]: detach };
  };
  const listedBy = (...accounts: string[]) =>
    vi.waitFor(() => expect([...relay.devices]).toEqual(accounts));
  const active = (accountId: string) =>
    vi.waitFor(() => expect(cloudAccountService.getState()).toEqual({ _tag: "Active", accountId }));
  const refresh = () => runtime.runPromise(refreshAgentAwarenessRegistration());
  /** Released also when the test fails, so the account service is free for the next one. */
  const pause = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    return { promise, resolve, [Symbol.dispose]: resolve };
  };

  beforeEach(() => {
    __resetAgentAwarenessRemoteRegistrationForTest();
    relay.calls.length = 0;
    relay.devices.clear();
    relay.registered = Promise.resolve();
    relay.removed = Promise.resolve();
    Object.assign(phone, { online: true, permission: Promise.resolve(), recordClearsThatFail: 0 });
  });

  it("removes this phone from it, while its relay tokens still work", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");
    relay.calls.length = 0;

    clerk.emit(null);

    await vi.waitFor(() => expect(relay.calls).toEqual(["remove from ada", "forget relay tokens"]));
    await listedBy();
  });

  it("removes this phone from it when another account replaces it", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");

    clerk.emit("bob");

    await listedBy("bob");
    expect(relay.calls).not.toContain("remove from bob");
  });

  it("signs the next account in while the relay does not answer", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");
    using answer = pause();
    relay.removed = answer.promise;

    clerk.emit(null);
    clerk.emit("bob");

    await active("bob");
    expect(relay.calls.at(-1)).toBe("remove from ada");
    answer.resolve();
    await listedBy("bob");
  });

  it("does not mix up its late token with the next account's", async () => {
    using clerk = attach();
    using late = pause();
    clerk.emit("ada", late.promise);
    await active("ada");
    clerk.emit("bob");
    await listedBy("bob");
    late.resolve();
    await late.promise;

    clerk.emit(null);

    await listedBy();
    expect(relay.calls).not.toContain("remove from ada");
  });

  it("removes this phone after a registration still running", async () => {
    using clerk = attach();
    using answer = pause();
    relay.registered = answer.promise;
    clerk.emit("ada");
    await vi.waitFor(() => expect(relay.calls).toContain("add to ada"));

    clerk.emit(null);
    await vi.waitFor(() => expect(cloudAccountService.getState()._tag).not.toBe("Active"));
    answer.resolve();

    await vi.waitFor(() => expect(relay.calls).toContain("remove from ada"));
    await listedBy();
  });

  it("registers the next account while its sign-in never answers", async () => {
    using clerk = attach();
    clerk.emit("ada", new Promise(() => {}));
    await active("ada");

    clerk.emit("bob");

    await listedBy("bob");
  });

  it("turns pushes off on the phone at once and removes its alerts, without a connection", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");
    phone.alerts.push("Ada's thread needs you");
    phone.online = false;
    relay.removed = new Promise(() => {});
    void refresh();
    await vi.waitFor(() => expect(phone.tokenAsk).not.toBeNull());

    clerk.emit(null);

    await vi.waitFor(() => expect(phone.pushesOn).toBe(false));
    expect(phone.alerts).toEqual([]);
  });

  it("gets the next account a token of its own when the last one's never came", async () => {
    using clerk = attach();
    phone.online = false;
    clerk.emit("ada");
    await vi.waitFor(() => expect(phone.tokenAsk).not.toBeNull());
    clerk.emit(null);
    await vi.waitFor(() => expect(phone.pushesOn).toBe(false));

    phone.online = true;
    clerk.emit("bob");

    await listedBy("bob");
    expect(phone.pushesOn).toBe(true);
    expect(agentAwarenessNotificationsReady()).toBe(true);
  });

  it("keeps pushes off when a permission check answers after the sign-out", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");
    using permission = pause();
    phone.permission = permission.promise;
    vi.mocked(Notifications.getPermissionsAsync).mockClear();
    const refreshing = refresh();
    await vi.waitFor(() => expect(Notifications.getPermissionsAsync).toHaveBeenCalled());

    clerk.emit(null);
    await vi.waitFor(() => expect(phone.pushesOn).toBe(false));
    permission.resolve();
    await refreshing;

    expect(phone.pushesOn).toBe(false);
  });

  it("keeps pushes off when a setting is changed after the sign-out", async () => {
    using clerk = attach();
    clerk.emit("ada");
    await listedBy("ada");
    clerk.emit(null);
    await vi.waitFor(() => expect(phone.pushesOn).toBe(false));

    await refresh();

    expect(phone.pushesOn).toBe(false);
  });

  it.each(["the same run", "a restart"])(
    "registers the same account again in %s although its old record cannot be cleared",
    async (when) => {
      const before = attach();
      before.emit("ada");
      await listedBy("ada");
      phone.recordClearsThatFail = Infinity;
      before.emit(null);
      await listedBy();
      if (when === "a restart") {
        before[Symbol.dispose]();
        __resetAgentAwarenessRemoteRegistrationForTest();
      }

      using clerk = when === "a restart" ? attach() : before;
      clerk.emit("ada");

      await listedBy("ada");
      expect(agentAwarenessNotificationsReady()).toBe(true);
      phone.recordClearsThatFail = 0;
    },
  );
});
