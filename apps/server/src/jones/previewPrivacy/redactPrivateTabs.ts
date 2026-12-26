import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

/** Leaves out where a private tab is and where it can go, for lists that agents read. */
export const redactPrivateTabs = (
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
): ReadonlyArray<PreviewSessionSnapshot> =>
  sessions.map((session) =>
    session.privateSignIn
      ? { ...session, navStatus: { _tag: "Idle" }, canGoBack: false, canGoForward: false }
      : session,
  );
