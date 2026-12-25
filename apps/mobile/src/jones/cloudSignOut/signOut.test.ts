/* oxlint-disable t3code/no-mock-soup-in-tests -- Clerk, the relay client and local account data are replaced; the account service is real. */
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const relay = vi.hoisted(() => ({ calls: [] as string[], removalAnswer: Promise.resolve() }));

vi.mock("../../lib/runtime", () => ({
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The account service is plain async code that runs its Effects on the app's runtime.
  runtime: ManagedRuntime.make(
    Layer.succeed(ManagedRelay.ManagedRelayClient, {
      resetTokenCache: Effect.sync(() => void relay.calls.push("forget relay tokens")),
    } as unknown as ManagedRelay.ManagedRelayClient["Service"]),
  ),
}));
vi.mock("../../features/agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: () => {},
  // Registering reads the account's token, as the real provider does.
  setAgentAwarenessRelayTokenProvider: (read: (() => Promise<string | null>) | null) => {
    void read?.();
  },
  unregisterAgentAwarenessDeviceForCurrentUser: (read: () => Promise<string | null>) =>
    Effect.promise(async () => {
      const token = await read();
      relay.calls.push(token === null ? "device left registered" : `remove device with ${token}`);
      await relay.removalAnswer;
    }),
}));
vi.mock("../../features/cloud/cloud-drafts", async () => {
  const { createRuntimeCommand } = await import("@t3tools/client-runtime/state/runtime");
  const Atom = await import("effect/reactivity/Atom");
  return {
    removeCloudEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
      label: "remove",
      execute: () => Effect.void,
    }),
  };
});
vi.mock("../../features/cloud/connectOnboarding", () => ({
  clearConnectOnboardingRequest: () => {},
  requestConnectOnboarding: () => {},
}));
vi.mock("../../features/cloud/publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));
vi.mock("../mobileOrchestrator/draftSubmission", () => ({
  reconcileOrchestratorDraftSubmissions: async () => {},
}));
vi.mock("../../state/thread-outbox", () => ({ threadOutboxManager: { load: async () => true } }));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: async () => null,
  restoreCloudComposerDrafts: async () => {},
}));

const { cloudAccountService } = await import("../../features/cloud/cloudAccountService");

type Clerk = Parameters<typeof cloudAccountService.attach>[0];
type Listener = (resources: { readonly user: { readonly id: string } | null }) => void;

/** Clerk drops its session together with its user, then tells its listeners. */
function fakeClerk() {
  let listener: Listener = () => {};
  const clerk = {
    session: null as unknown,
    addListener: (next: Listener) => {
      listener = next;
      return () => {};
    },
  };
  return {
    clerk: clerk as unknown as Clerk,
    change: (id: string | null, answer: Promise<void> = Promise.resolve()) => {
      const user = id === null ? null : { id };
      clerk.session = user && { user, getToken: () => answer.then(() => `the token of ${id}`) };
      listener({ user });
    },
  };
}

beforeEach(() => {
  relay.calls.length = 0;
  relay.removalAnswer = Promise.resolve();
});

it("removes this phone from the account that signed out, while its relay tokens still work", async () => {
  const { clerk, change } = fakeClerk();
  using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
  change("ada");
  await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Active"));

  change(null);

  await vi.waitFor(() =>
    expect(relay.calls).toEqual(["remove device with the token of ada", "forget relay tokens"]),
  );
});

it("removes this phone from the account that was replaced, not from the new one", async () => {
  const { clerk, change } = fakeClerk();
  using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
  change("ada");
  await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Active"));

  change("bob");

  await vi.waitFor(() =>
    expect(cloudAccountService.getState()).toEqual({ _tag: "Active", accountId: "bob" }),
  );
  expect(relay.calls).toEqual(["remove device with the token of ada", "forget relay tokens"]);
});

it("signs the next account in while the relay does not answer for the last one", async () => {
  const { clerk, change } = fakeClerk();
  using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
  change("ada");
  await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Active"));
  const answer = Promise.withResolvers<void>();
  // Also when the test fails, so the account service is free for the next one.
  using _answered = { [Symbol.dispose]: answer.resolve };
  relay.removalAnswer = answer.promise;

  change(null);
  change("bob");

  await vi.waitFor(() =>
    expect(cloudAccountService.getState()).toEqual({ _tag: "Active", accountId: "bob" }),
  );
  expect(relay.calls).toEqual(["remove device with the token of ada"]);
});

it("removes this phone from the next account too, after a late answer for the last one", async () => {
  const { clerk, change } = fakeClerk();
  using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
  const late = Promise.withResolvers<void>();
  change("ada", late.promise);
  await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Active"));
  change("bob");
  await vi.waitFor(() =>
    expect(cloudAccountService.getState()).toEqual({ _tag: "Active", accountId: "bob" }),
  );
  late.resolve();
  await vi.waitFor(() => expect(relay.calls).toEqual(["forget relay tokens"]));
  relay.calls.length = 0;

  change(null);

  await vi.waitFor(() =>
    expect(relay.calls).toEqual(["remove device with the token of bob", "forget relay tokens"]),
  );
});
