import { createDescendantApprovalAtoms } from "@t3tools/client-runtime/jones/descendant-approval";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { m } from "../i18n/currentMessages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";

// Upstream's thread error is now structured; the approval card shows it as text.
const threadRefsByKey = new Map<string, ScopedThreadRef>();
const threadErrorMessageAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = threadRefsByKey.get(key);
    const error = ref ? get(environmentThreadDetails.errorAtom(ref)) : null;
    return error === null ? null : threadErrorText(error, m);
  }).pipe(Atom.setIdleTTL(0)),
);
const threadErrorMessageAtom = (ref: ScopedThreadRef) => {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  threadRefsByKey.set(key, ref);
  return threadErrorMessageAtomFamily(key);
};

export const descendantApprovals = createDescendantApprovalAtoms({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  presentationAtom: environmentPresentations.presentationAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  sessionStateAtom: environmentSession.sessionStateValueAtom,
  threadStatusAtom: environmentThreadDetails.statusAtom,
  threadErrorAtom: threadErrorMessageAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
