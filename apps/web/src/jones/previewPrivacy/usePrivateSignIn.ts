import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { toastManager } from "../../components/ui/toast";
import { previewEnvironment } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export interface PrivateSignInControl {
  /** Agents are shut out of the tab. The server says so, so every client agrees. */
  readonly active: boolean;
  readonly busy: boolean;
  readonly set: (active: boolean) => void;
}

/** Null when the tab cannot be private: it is a desktop-only tab, or its server is older. */
export function usePrivateSignIn(
  threadRef: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
): PrivateSignInControl | null {
  const gt = useGT();
  const messages = useMessages();
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId))?.environment
      .capabilities.previewPrivateSignIn === true;
  const setPrivateSignIn = useAtomCommand(previewEnvironment.setPrivateSignIn, "private sign-in");
  const [busy, setBusy] = useState(false);
  if (!supported || snapshot?.runtime !== "server") return null;

  const set = async (active: boolean) => {
    setBusy(true);
    const result = await setPrivateSignIn({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, tabId: snapshot.tabId, private: active },
    });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: active ? gt`Private sign-in did not start` : gt`Private sign-in is still on`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`An error occurred.`,
    });
  };
  return { active: snapshot.privateSignIn === true, busy, set: (active) => void set(active) };
}
