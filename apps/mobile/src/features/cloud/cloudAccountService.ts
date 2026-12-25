import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { reconcileOrchestratorDraftSubmissions } from "../../jones/mobileOrchestrator/draftSubmission";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadOutboxManager } from "../../state/thread-outbox";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

// Clerk drops the session before it reports a sign-out, so removing this device from the relay
// needs the last token the session gave.
let lastRelayToken: { readonly accountId: string; readonly token: string } | null = null;

function clerkTokenReader(clerk: ClerkInstance, accountId: string): () => Promise<string | null> {
  return async () => {
    const { session } = clerk;
    if (!session) return null;
    const token = await session.getToken(resolveRelayClerkTokenOptions());
    if (token && session.user?.id === accountId) lastRelayToken = { accountId, token };
    return token;
  };
}

const cleanUpCloudAccount = async (accountId: string | null, wasActive: boolean) => {
  const clerkToken = lastRelayToken?.accountId === accountId ? lastRelayToken.token : null;
  lastRelayToken = null;
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (wasActive) {
    // Before the relay tokens go: the Clerk token may be too old to get another one.
    const unregistration = await settleAsyncResult(() =>
      runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(async () => clerkToken)),
    );
    reportAtomCommandResult(unregistration, { label: "cloud account cleanup" });
  }
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const reset = await settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
  reportAtomCommandResult(reset, { label: "cloud account cleanup" });
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ accountId, wasActive }) => cleanUpCloudAccount(accountId, wasActive),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount, false);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
    if (!isCurrent()) return;
    const loaded = await threadOutboxManager.load();
    if (isCurrent()) await reconcileOrchestratorDraftSubmissions(loaded);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, clerkTokenReader(source, accountId));
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
