import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  type ManagedRelaySessionInput,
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
  readSignIn?: ManagedRelaySessionInput["readSignIn"],
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
    ...(readSignIn ? { readSignIn } : {}),
  });
}

/**
 * The signed-in account with the last token its session gave. Clerk drops the session before it
 * reports a sign-out, so removing this device from the relay needs that token.
 */
interface ActiveAccount {
  readonly accountId: string;
  token: string | null;
}
let activeAccount: ActiveAccount | null = null;

function clerkTokenReader(clerk: ClerkInstance, accountId: string): () => Promise<string | null> {
  // Each account keeps its own token, so a late answer for one never reaches the next.
  const account: ActiveAccount =
    activeAccount?.accountId === accountId ? activeAccount : { accountId, token: null };
  activeAccount = account;
  return async () => {
    const { session } = clerk;
    if (!session || (session.user && session.user.id !== accountId)) return null;
    const token = await session.getToken(resolveRelayClerkTokenOptions());
    account.token = token ?? account.token;
    return token;
  };
}

/** The plain session token only says who is signed in. Fresh, so a sign-out elsewhere shows. */
const signInReader = (clerk: ClerkInstance) => () => {
  const { session } = clerk;
  return session
    ? { id: session.id, readToken: () => session.getToken({ skipCache: true }) }
    : null;
};

/** Relay work for the account that left. It has its own time limits, and nothing waits for it. */
const leaveRelay = async (clerkToken: string | null) => {
  if (clerkToken !== null) {
    // Before the relay tokens go: the Clerk token may be too old to get another one.
    const unregistration = await settleAsyncResult(() =>
      runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(async () => clerkToken)),
    );
    reportAtomCommandResult(unregistration, { label: "cloud account cleanup" });
  }
  const reset = await settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
  reportAtomCommandResult(reset, { label: "cloud account cleanup" });
};

const cleanUpCloudAccount = async (accountId: string | null) => {
  const leaving =
    accountId === null || activeAccount?.accountId === accountId ? activeAccount : null;
  if (leaving) activeAccount = null;
  void leaveRelay(leaving?.token ?? null);
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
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
  cleanUp: ({ accountId }) => cleanUpCloudAccount(accountId),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
    if (!isCurrent()) return;
    const loaded = await threadOutboxManager.load();
    if (isCurrent()) await reconcileOrchestratorDraftSubmissions(loaded);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, clerkTokenReader(source, accountId), signInReader(source));
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
