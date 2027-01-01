import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { showPrivateReleaseNotice } from "./showPrivateReleaseNotice";
import { toastManager } from "../../components/ui/toast";
import { previewEnvironment } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export interface PrivateSignInControl {
  /** Agents are shut out of the tab. The server says so, so every client agrees. */
  readonly active: boolean;
  readonly warning?: string | undefined;
  readonly unavailable?: string | undefined;
  readonly busy: boolean;
  readonly set: (active: boolean) => void;
}

/** Server tabs explain why a private stream is unavailable. Local-only tabs have no server control. */
export function usePrivateSignIn(
  threadRef: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
  endOnStream?: () => boolean | undefined,
): PrivateSignInControl | null {
  const gt = useGT();
  const messages = useMessages();
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId))?.environment
      .capabilities.previewExclusivePrivateSignIn === true;
  const setPrivateSignIn = useAtomCommand(previewEnvironment.setPrivateSignIn, "private sign-in");
  const warning = useRef<{ key: string; id: string } | null>(null);
  const [busyTabs, setBusyTabs] = useState<ReadonlySet<string>>(() => new Set());
  if (snapshot?.runtime !== "server") return null;
  const unavailable = !supported
    ? gt`Update the server for exclusive private sign-in.`
    : !snapshot.headless
      ? gt`Private sign-in requires a streamed tab.`
      : undefined;

  const key = `${scopedThreadKey(threadRef)}\0${snapshot.tabId}`;
  const busy = busyTabs.has(key);
  const set = async (active: boolean) => {
    if (busy || (active && unavailable)) return;
    // On a capable stream, queue the handoff behind typing. Older servers only have the RPC.
    if (!active && endOnStream?.()) return;
    setBusyTabs((tabs) => new Set(tabs).add(key));
    const result = await setPrivateSignIn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        tabId: snapshot.tabId,
        private: active,
        ...(!active
          ? { releaseWarningId: warning.current?.key === key ? warning.current.id : null }
          : {}),
      },
    }).finally(() => {
      setBusyTabs((tabs) => {
        const next = new Set(tabs);
        next.delete(key);
        return next;
      });
    });
    if (result._tag === "Success") {
      const notice = result.value;
      if (notice)
        showPrivateReleaseNotice(notice.outcome, messages, () => {
          if (notice.outcome === "changed") warning.current = { key, id: notice.warningId };
        });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    if (!active) return showPrivateReleaseNotice("failed", messages);
    toastManager.add({
      type: "error",
      title: gt`Private sign-in did not start`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`An error occurred.`,
    });
  };
  return {
    active: snapshot.privateSignIn === true,
    warning:
      snapshot.privateSignIn && !supported
        ? gt`This server only blocks agents. Other viewers may see this page.`
        : undefined,
    unavailable: snapshot.privateSignIn ? undefined : unavailable,
    busy,
    set: (active) => void set(active),
  };
}
