import {
  classifyGuardHoldFailure,
  createGuardHoldOverlay,
  guardHoldApproveResolution,
  guardHoldDenyAllResolution,
  type GuardHoldOverlay,
  type GuardHoldOverlayState,
} from "@t3tools/client-runtime/jones/attention-notifications";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  DestructiveGuardHold,
  DestructiveGuardHoldResolution,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { readEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DestructiveHandlers } from "./AttentionNotificationDock";
import { guardDraftKey, type AttentionEntry } from "./attentionStack";
import { getAnswerDraftStore, markAnsweredLocally } from "./attentionStores";

const resolveHold = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:guard-hold-resolve",
  tag: "guardHold.resolve",
});
const listHolds = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:guard-hold-list",
  tag: "guardHold.list",
});

let overlay: GuardHoldOverlay | null = null;

/** This window's answered, reloaded and in-flight holds, shared by every stack surface in it. */
export function getGuardHoldOverlay(): GuardHoldOverlay {
  return (overlay ??= createGuardHoldOverlay());
}

/** The overlay's current state, as a render input so derived entries follow its changes. */
export function useGuardHoldOverlayState(): GuardHoldOverlayState {
  const store = getGuardHoldOverlay();
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

type DestructiveEntry = Extract<AttentionEntry, { kind: "destructive" }>;

interface GuardHoldAnswerDeps {
  readonly resolve: (target: {
    readonly environmentId: DestructiveEntry["environmentId"];
    readonly input: DestructiveGuardHoldResolution;
  }) => Promise<AtomCommandResult<DestructiveGuardHold, unknown>>;
  readonly list: (target: {
    readonly environmentId: DestructiveEntry["environmentId"];
    readonly input: { readonly threadId: DestructiveGuardHold["threadId"] };
  }) => Promise<
    AtomCommandResult<{ readonly holds: ReadonlyArray<DestructiveGuardHold> }, unknown>
  >;
  readonly text: {
    readonly couldNotAnswer: string;
    readonly notConnected: string;
    readonly alreadyEnded: string;
    readonly changed: string;
    readonly reviewCurrent: string;
  };
}

/** Reads the server's current copy of a hold: a newer revision replaces it, an ended one goes. */
async function reloadGuardHold(
  deps: GuardHoldAnswerDeps,
  entry: DestructiveEntry,
  hold: DestructiveGuardHold,
): Promise<void> {
  const store = getGuardHoldOverlay();
  const result = await deps.list({
    environmentId: entry.environmentId,
    input: { threadId: hold.threadId },
  });
  if (result._tag !== "Success") return;
  const current = result.value.holds.find((candidate) => candidate.holdId === hold.holdId);
  if (current === undefined || current.revision !== hold.revision || current.status !== "pending")
    getAnswerDraftStore().remove(guardDraftKey(hold));
  if (current === undefined || current.status !== "pending") store.settle(entry.key);
  else store.replace(entry.key, current);
}

async function answerGuardHold(
  deps: GuardHoldAnswerDeps,
  entry: DestructiveEntry,
  payload: DestructiveGuardHoldResolution,
): Promise<void> {
  const store = getGuardHoldOverlay();
  const hold = entry.hold;
  if (hold === undefined || store.snapshot().resolving.has(entry.key)) return;
  const environment = readEnvironment(entry.environmentId);
  if (
    environment?.connection.phase !== "connected" ||
    environment.serverConfig?.environment.capabilities.supportsDestructiveGuardHolds !== true
  ) {
    toastManager.add({
      type: "error",
      title: deps.text.couldNotAnswer,
      description: deps.text.notConnected,
    });
    return;
  }
  store.setResolving(entry.key, true);
  try {
    const result = await deps.resolve({ environmentId: entry.environmentId, input: payload });
    if (result._tag === "Success") {
      markAnsweredLocally(entry.key);
      getAnswerDraftStore().remove(guardDraftKey(hold));
      store.settle(entry.key);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    if (isAtomCommandOutcomeUnknown(result)) {
      // The answer may or may not have landed; the server's current copy says which.
      await reloadGuardHold(deps, entry, hold);
      return;
    }
    const error = squashAtomCommandFailure(result);
    const message = error instanceof Error ? error.message : undefined;
    switch (classifyGuardHoldFailure(error)) {
      case "ended":
        getAnswerDraftStore().remove(guardDraftKey(hold));
        store.settle(entry.key);
        toastManager.add({
          type: "info",
          title: deps.text.alreadyEnded,
          ...(message === undefined ? {} : { description: message }),
        });
        return;
      case "changed":
        toastManager.add({
          type: "warning",
          title: deps.text.changed,
          description: deps.text.reviewCurrent,
        });
        await reloadGuardHold(deps, entry, hold);
        return;
      case "failed":
        toastManager.add({
          type: "error",
          title: deps.text.couldNotAnswer,
          ...(message === undefined ? {} : { description: message }),
        });
        return;
    }
  } finally {
    store.setResolving(entry.key, false);
  }
}

/**
 * Answers guard holds through `guardHold.resolve`, naming the hold and the revision the card
 * showed. A hold that already ended leaves the stack; one that changed is reloaded so the card
 * shows the current items; anything else keeps the card for another try.
 */
export function useGuardHoldHandlers(): DestructiveHandlers {
  const gt = useGT();
  const resolve = useAtomCommand(resolveHold, { reportFailure: false });
  const list = useAtomCommand(listHolds, { reportFailure: false });
  const overlay = useGuardHoldOverlayState();
  const deps: GuardHoldAnswerDeps = {
    resolve,
    list,
    text: {
      couldNotAnswer: gt`Could not answer the approval request`,
      notConnected: gt`This environment is not connected.`,
      alreadyEnded: gt`This approval request already ended`,
      changed: gt`This approval request changed`,
      reviewCurrent: gt`Review the current items before answering.`,
    },
  };

  return {
    onApprove: (entry, decision) => {
      if (entry.hold === undefined) return;
      void answerGuardHold(deps, entry, guardHoldApproveResolution(entry.hold, decision));
    },
    onDenyAll: (entry, note) => {
      if (entry.hold === undefined) return;
      void answerGuardHold(deps, entry, guardHoldDenyAllResolution(entry.hold, note));
    },
    isResolving: (entry) => overlay.resolving.has(entry.key),
  };
}
