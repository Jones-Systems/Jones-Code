import * as Schema from "effect/Schema";
import type { CDPSession } from "playwright-core";
import type { PreviewNavStatus } from "@t3tools/contracts/preview";
import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";

import { BrowserControlInterrupted, type SessionControl } from "../../preview/SessionControl.ts";

/** Only the top-level document is handed off. Stop cancels other traffic too,
 * so never use it for child frames, scheduled refreshes or subresources. */
export function watchPrivateNavigation(cdp: CDPSession, main: string) {
  let pending = false;
  let commits = 0;
  let changes = 0;
  let address: string | undefined;
  const committed = (url: string) => {
    commits++;
    if (url !== address) changes++;
    address = url;
  };
  cdp.on("Page.frameStartedNavigating", ({ frameId, navigationType }) => {
    if (
      frameId === main &&
      navigationType !== "sameDocument" &&
      navigationType !== "historySameDocument"
    )
      pending = true;
  });
  cdp.on("Page.frameNavigated", ({ frame }) => {
    if (frame.id !== main) return;
    pending = false;
    committed(frame.url + (frame.urlFragment ?? ""));
  });
  cdp.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
    if (frameId === main) committed(url);
  });
  cdp.on("Page.frameStoppedLoading", ({ frameId }) => {
    if (frameId === main) pending = false;
  });
  return {
    releaseWarningId: undefined as string | undefined,
    get commits() {
      return commits;
    },
    get changes() {
      return changes;
    },
    get pending() {
      return pending;
    },
    async stopPending() {
      if (pending) await cdp.send("Page.stopLoading");
    },
    // A renderer read can hang for the entire provisional navigation.
    async read<A>(run: () => Promise<A>) {
      const started = Promise.withResolvers<null>();
      const wake = ({ frameId }: { frameId: string }) => {
        if (frameId === main) started.resolve(null);
      };
      cdp.on("Page.frameStartedNavigating", wake);
      try {
        return await Promise.race([run(), started.promise]);
      } finally {
        cdp.off("Page.frameStartedNavigating", wake);
      }
    },
  };
}

export class PrivatePageChanged extends Schema.TaggedError<PrivatePageChanged>()(
  "PrivatePageChanged",
  { warningId: Schema.String },
) {}
export interface PrivateRelease {
  readonly signal: AbortSignal;
  changes: number;
  readonly retry: boolean;
  cleared: boolean;
}

/** The part of a server browser tab that private sign-in works with. */
interface PrivateTab {
  readonly control: SessionControl;
  readonly privateNavigation?: ReturnType<typeof watchPrivateNavigation>;
}

/** A tab and every pop-up that led from it. Their pages can script each other. */
interface Family {
  readonly keys: Set<string>;
  private: boolean;
  /** Shared by an unclaimed handoff, its claimant and its pop-ups until release. */
  epoch?: symbol;
  /** Authenticated environment session, shared across a reconnect and this family's pop-ups. */
  exclusivePrivateViewerSessionId?: string;
  /** Counts how often private sign-in started, so work that ran across one is noticed. */
  starts: number;
  waits?: AbortController;
  inputDropped?: boolean;
  /** The tab an agent handed over, until that agent's thread is told the sign-in is over. */
  askedFrom?: string;
  ending?: { readonly starts: number; readonly done: Promise<"cleared" | void> };
}

/**
 * Keeps agents out of a browser tab while a person signs in there. It is keyed by tab, not by page
 * or viewer, so a crashed page that opens again and a lost connection both stay private. Only
 * `end`, which no agent can reach, and closing the tab let go of it. A server restart closes every
 * server tab, so nothing private is left to protect or to reveal.
 */
export const makePrivateSignIn = <Tab extends PrivateTab>(host: {
  readonly tabs: ReadonlyMap<string, Tab>;
  readonly isStreamed?: (tab: Tab) => boolean;
  readonly controllerSession?: (tab: Tab) => string | undefined;
  /** Tells clients whether the tab is private, also while its page is still being opened. */
  readonly publish: (
    tabKey: string,
    isPrivate: boolean,
    navStatus?: PreviewNavStatus,
  ) => Promise<void>;
  /** Returns only the document the owner is sharing. Validate the entire group before opening it. */
  readonly prepareRelease: (
    tab: Tab,
    attempt: PrivateRelease,
    until: number,
  ) => Promise<{
    readonly navStatus: PreviewNavStatus;
    readonly current: () => boolean;
  }>;
  /** Throws away what a recording holds, finished or not. */
  readonly discardRecording: (tab: Tab) => Promise<void>;
  /** Lets the person's input finish, then takes control back from their viewer. */
  readonly releaseViewer: (tab: Tab) => Promise<void>;
  /** Tells the tab's viewers who has it now. */
  readonly changed: (tab: Tab, isPrivate: boolean) => void;
  /** Called once per sign-in an agent asked for: after its release, or when its last tab closed. */
  readonly askedSignInOver?: (tabKey: string, how: "ended" | "closed") => void;
}) => {
  const families = new Map<string, Family>();
  /** Requests a page made while it was private, whose answers can arrive later. */
  const privateRequests = new WeakMap<object, symbol>();

  const familyOf = (tabKey: string) => {
    let family = families.get(tabKey);
    if (!family)
      families.set(tabKey, (family = { keys: new Set([tabKey]), private: false, starts: 0 }));
    return family;
  };
  const isPrivate = (tabKey: string) => families.get(tabKey)?.private === true;
  const epoch = (tabKey: string) => families.get(tabKey)?.epoch;
  const assertInputComplete = (tabKey: string) => {
    if (families.get(tabKey)?.inputDropped) throw new BrowserControlInterrupted();
  };
  const openTabs = (family: Family) =>
    [...family.keys].flatMap((tabKey) => host.tabs.get(tabKey) ?? []);
  const publish = (family: Family) =>
    Promise.all([...family.keys].map((tabKey) => host.publish(tabKey, family.private)));

  /** What an agent has queued never runs, and it has to look at the page again. */
  const changedHands = (family: Family) => {
    for (const tab of openTabs(family)) {
      tab.control.interrupt();
      host.changed(tab, family.private);
    }
  };

  /** `published` is what clients were told already, from the opener's session at that time. */
  const join = (tabKey: string, family: Family, published = false) => {
    family.keys.add(tabKey);
    families.set(tabKey, family);
    if (family.private !== published) void host.publish(tabKey, family.private);
  };

  /** Call before anyone can hear of the tab, so there is no moment at which it is public. */
  const keepPrivate = (tabKey: string) => {
    const family = familyOf(tabKey);
    family.private = true;
    family.starts += 1;
    family.epoch = Symbol();
  };

  const takeAskedFrom = (family: Family) => {
    const { askedFrom } = family;
    delete family.askedFrom;
    return askedFrom;
  };

  const assertAgentMayUse = (tabKey: string) => {
    if (isPrivate(tabKey))
      throw new BrowserControlInterrupted({
        message: "A person is signing in privately in this browser tab.",
        reason: "privateSignIn",
      });
  };

  /** Returns whether the tab was private at any time since this call. */
  const watch = (tabKey: string) => {
    const family = familyOf(tabKey);
    const { starts, private: before } = family;
    return () => before || family.private || family.starts !== starts;
  };

  return {
    isPrivate,
    // Playwright's buffered diagnostics cannot distinguish public and private events.
    mayReadHistory: (key: string) => !isPrivate(key) && !families.get(key)?.starts,
    epoch,
    owner: (key: string) => {
      const family = families.get(key);
      return family?.private ? (family.exclusivePrivateViewerSessionId ?? null) : undefined;
    },
    mayView: (key: string, sessionId: string) => {
      const family = families.get(key);
      return !family?.private || family.exclusivePrivateViewerSessionId === sessionId;
    },
    owns: (key: string, sessionId: string) =>
      families.get(key)?.exclusivePrivateViewerSessionId === sessionId,
    mayClaim: (key: string, sessionId: string) => {
      const owner = families.get(key)?.exclusivePrivateViewerSessionId;
      return owner === undefined || owner === sessionId;
    },
    /** An agent can request privacy before anyone is watching. Only an operator taking control claims it. */
    claim: (key: string, sessionId: string) => {
      const family = families.get(key);
      if (!family?.private) return;
      if (
        family.exclusivePrivateViewerSessionId !== undefined &&
        family.exclusivePrivateViewerSessionId !== sessionId
      )
        throw new BrowserControlInterrupted();
      if (family.exclusivePrivateViewerSessionId === undefined) {
        family.exclusivePrivateViewerSessionId = sessionId;
        for (const tab of openTabs(family)) host.changed(tab, true);
        // Publish again so the new owner receives the current navigation state.
        void publish(family);
      }
    },
    assertAgentMayUse,
    assertInputComplete,
    // A missing keystroke cannot be recovered by retrying Release or changing viewers.
    inputDropped: (tabKey: string) => {
      const family = families.get(tabKey);
      if (family?.private) family.inputDropped = true;
    },
    watch,
    /** Stop polling immediately, including when the page has stopped answering. */
    waitSignal: (tabKey: string) => {
      assertAgentMayUse(tabKey);
      const family = familyOf(tabKey);
      return (family.waits ??= new AbortController()).signal;
    },
    currentSignIn: (tabKey: string) => {
      const family = familyOf(tabKey);
      const starts = family.starts;
      return () => family.private && family.starts === starts && families.get(tabKey) === family;
    },

    /** Runs an agent's work, unless the tab is private or becomes private before it is done. */
    guard: async <A>(tabKey: string, run: (check: () => void) => Promise<A>): Promise<A> => {
      assertAgentMayUse(tabKey);
      // Dialog lookup can name a missing tab. Don't create a family before it joins its opener.
      const wasPrivate =
        host.tabs.has(tabKey) || families.has(tabKey)
          ? watch(tabKey)
          : () => isPrivate(tabKey) || (families.get(tabKey)?.starts ?? 0) > 0;
      const check = () => {
        if (wasPrivate())
          throw new BrowserControlInterrupted({
            reason: "privateSignInInterrupted",
            message: "Private sign-in interrupted work already in progress. Its effect is unknown.",
          });
      };
      const outcome = await run(check).then(
        (value) => () => value,
        (cause: unknown) => () => {
          throw cause;
        },
      );
      // An error can quote the page too, so it comes out only after the check.
      check();
      return outcome();
    },

    /** Call when a pop-up appears: its opener can close before the pop-up has a tab of its own. */
    popupFrom: (openerKey: string) => {
      const family = familyOf(openerKey);
      return { join: (tabKey: string) => join(tabKey, family) };
    },

    /** A tab a client opened for a link in another tab. Pop-ups have joined already. */
    openedFrom: (
      tabKey: string,
      openerKey: string,
      session: { readonly privateSignIn?: boolean | undefined },
    ) => {
      if (families.has(tabKey)) return;
      const opener = families.get(openerKey);
      if (opener) join(tabKey, opener, session.privateSignIn);
      // Its private opener has closed since, but a person still has to end this one.
      else if (session.privateSignIn) keepPrivate(tabKey);
    },

    keepPrivate,
    /** An agent asked for the sign-in in a tab that `keepPrivate` made, so its end wakes them. */
    asked: (tabKey: string) => {
      const family = families.get(tabKey);
      if (family?.private) family.askedFrom = tabKey;
    },

    started: (tabKey: string, request: object, redirectedFrom?: object | null) => {
      const source = (redirectedFrom && privateRequests.get(redirectedFrom)) ?? epoch(tabKey);
      if (source) privateRequests.set(request, source);
    },
    expired: (tabKey: string, request: object) => {
      const source = privateRequests.get(request);
      return source !== undefined && source !== epoch(tabKey);
    },
    /** Whether agents must never hear about this request, not even after sign-in. */
    hides: (tabKey: string, request: object) => isPrivate(tabKey) || privateRequests.has(request),

    start: async (tabKey: string, sessionId?: string) => {
      const family = familyOf(tabKey);
      if (
        host.isStreamed &&
        [...family.keys].some((key) => {
          const tab = host.tabs.get(key);
          return !tab || !host.isStreamed?.(tab);
        })
      )
        throw new BrowserControlInterrupted({
          message:
            "Private sign-in requires a streamed tab. Close native tabs in this group and use a streamed browser.",
        });
      const owners = new Set([
        sessionId,
        family.exclusivePrivateViewerSessionId,
        ...openTabs(family).map((tab) => host.controllerSession?.(tab)),
      ]);
      owners.delete(undefined);
      if (owners.size > 1) throw new BrowserControlInterrupted();
      // A controller can be assigned automatically on attach. An agent handoff must
      // leave the private stream hidden until an operator explicitly takes control.
      if (sessionId !== undefined) family.exclusivePrivateViewerSessionId = sessionId;
      else family.askedFrom = tabKey;
      family.private = true;
      family.epoch ??= Symbol();
      family.starts += 1;
      for (const tab of openTabs(family))
        if (tab.privateNavigation) tab.privateNavigation.releaseWarningId = undefined;
      delete family.inputDropped;
      family.waits?.abort();
      delete family.waits;
      changedHands(family);
      const tabs = openTabs(family);
      await Promise.all([
        publish(family),
        ...tabs.map(host.discardRecording),
        ...(family.exclusivePrivateViewerSessionId === undefined
          ? tabs.filter((tab) => tab.control.controller !== null).map(host.releaseViewer)
          : []),
      ]);
    },

    end: (
      tabKey: string,
      sessionId: string,
      warningId?: string | null,
    ): Promise<"cleared" | void> => {
      const family = families.get(tabKey);
      if (!family?.private) return family?.ending?.done ?? Promise.resolve();
      const owned = () =>
        families.get(tabKey) === family && family.exclusivePrivateViewerSessionId === sessionId;
      if (!owned()) return Promise.reject(new BrowserControlInterrupted());
      const { starts, ending } = family;
      if (ending?.starts === starts) return ending.done;
      // One failed tab also retires any sibling still preparing this attempt.
      const release = new AbortController();
      const done = (async () => {
        // A release from an earlier sign-in may still be draining viewer input.
        if (ending) await ending.done;
        if (family.starts !== starts) return;
        if (!owned()) throw new BrowserControlInterrupted();
        const tabs = openTabs(family);
        const begin = (tab: Tab): PrivateRelease => {
          const navigation = tab.privateNavigation;
          // A lost reply or a client that cannot display the warning cannot authorize a clear.
          const retry = !!warningId && navigation?.releaseWarningId === warningId;
          if (navigation) navigation.releaseWarningId = undefined;
          return {
            signal: release.signal,
            changes: navigation?.changes ?? 0,
            retry,
            cleared: false,
          };
        };
        const attempts = new Map(tabs.map((tab) => [tab, begin(tab)]));
        await Promise.all(tabs.map(host.releaseViewer));
        if (family.starts !== starts) return;
        if (!owned()) throw new BrowserControlInterrupted();
        assertInputComplete(tabKey);
        // Validate the whole family synchronously. If a sibling navigates while
        // another is preparing, repeat within the original release budget.
        const deadline = performance.now() + 5000;
        const prepare = async (key: string) => {
          const tab = host.tabs.get(key);
          if (!tab) throw new BrowserControlInterrupted();
          const attempt = attempts.get(tab) ?? begin(tab);
          attempts.set(tab, attempt);
          const document = await host.prepareRelease(tab, attempt, deadline);
          return { key, tab, document };
        };
        let pages;
        do {
          if (performance.now() >= deadline) throw new BrowserControlInterrupted();
          pages = await Promise.all([...family.keys].map(prepare));
          if (family.starts !== starts) return;
          if (
            !owned() ||
            pages.length !== family.keys.size ||
            pages.some(
              ({ key, tab }) =>
                !family.keys.has(key) ||
                host.tabs.get(key) !== tab ||
                tab.control.controller !== null,
            )
          )
            throw new BrowserControlInterrupted();
          assertInputComplete(tabKey);
        } while (pages.some(({ document }) => !document.current()));
        family.private = false;
        const askedFrom = takeAskedFrom(family);
        delete family.epoch;
        delete family.exclusivePrivateViewerSessionId;
        changedHands(family);
        await Promise.all(
          pages.map(({ key, document }) => host.publish(key, false, document.navStatus)),
        );
        if (askedFrom !== undefined) host.askedSignInOver?.(askedFrom, "ended");
        if (pages.some(({ tab }) => attempts.get(tab)?.cleared)) return "cleared" as const;
      })().finally(() => {
        release.abort();
        if (family.ending?.done === done) delete family.ending;
      });
      family.ending = { starts, done };
      return done;
    },

    /** The tab closed for good. */
    forget: (tabKey: string) => {
      const family = families.get(tabKey);
      families.delete(tabKey);
      if (!family?.keys.delete(tabKey) || family.keys.size > 0) return;
      const askedFrom = takeAskedFrom(family);
      if (askedFrom !== undefined) host.askedSignInOver?.(askedFrom, "closed");
    },

    /** The server is stopping. The tabs it closes must not start new work in their threads. */
    stop: () => {
      for (const family of families.values()) takeAskedFrom(family);
    },
  };
};

/** All an agent learns about a private tab. Nothing here comes from the page. */
export const privateTabStatus = (
  status: Pick<PreviewAutomationStatus, "tabId" | "visible" | "notVisibleReason" | "tabs"> & {
    readonly ownedByCaller: boolean;
    readonly generation: number;
  },
): PreviewAutomationStatus => {
  const { ownedByCaller, generation, ...rest } = status;
  return {
    ...rest,
    available: true,
    url: null,
    title: null,
    loading: false,
    privateSignIn: true,
    control: { owner: "human", ownedByCaller, generation },
  };
};
