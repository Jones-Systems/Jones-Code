import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import {
  isMachineLocalUrlHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

import { ServerBrowserOperationError, toOperationError } from "../../preview/ServerBrowserPage.ts";

/** A tab a desktop app draws, so this server cannot decide who sees its page. */
export interface SignInSource {
  readonly key: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly agentId: string;
  readonly profileId: string | undefined;
  /** The page it shows, or null when it shows none. */
  readonly address: string | null;
  /** Drawn on the viewer's computer. Only its loopback traffic reaches this one, by tunnel. */
  readonly remote: boolean;
}

const refuse = (message: string) =>
  new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message });

/**
 * Where a private copy of a page starts. Queries and fragments stay behind: they hold submitted
 * form fields, one-time codes and tokens, and a second visit could use those up. The state they
 * name also belongs to the other browser's cookies, so a sign-in resumed from it would fail.
 */
const signInAddress = ({ address, remote }: Pick<SignInSource, "address" | "remote">) => {
  const url = address === null ? null : URL.parse(address);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    throw refuse(
      "This tab shows no web page to sign in to. Open the sign-in page in it, then ask for private sign-in again.",
    );
  // The same private address can be another device here, which would then be sent the password.
  if (
    remote &&
    isPrivateNetworkHost(url.hostname) &&
    !isMachineLocalUrlHost(url.hostname) &&
    !isTailnetHost(url.hostname)
  )
    throw refuse(
      "The user's own computer draws this tab, and its address is on a private network that can lead somewhere else from this server. No tab was opened. Use preview_open with reuseExistingTab false to open the page from this server. If that is the right page, ask for private sign-in with that tabId. If not, tell the user that this page cannot be kept private.",
    );
  const trimmed = url.search !== "" || url.hash !== "";
  url.username = url.password = url.search = url.hash = "";
  return { url: url.href, trimmed };
};

interface Copy {
  readonly source: SignInSource;
  readonly url: string;
  readonly trimmed: boolean;
  key: string;
  opening: Promise<string>;
}

/**
 * Gives a desktop-drawn tab that an agent wants signed in a streamed tab at the same address,
 * private before its session or page exists. Nothing else is carried over, least of all cookies.
 */
export const makeSignInCopies = <Tab>(host: {
  readonly isOpen: (key: string) => boolean;
  readonly isPrivate: (key: string) => boolean;
  /** `beforePublish` runs before any client or agent can hear of the tab. */
  readonly open: (
    source: SignInSource,
    url: string,
    beforePublish: (key: string) => void,
  ) => Promise<Tab>;
  readonly keepPrivate: (key: string) => void;
  /** Rejects when the first page did not load. */
  readonly load: (tab: Tab) => Promise<void>;
  readonly close: (tab: Tab) => Promise<void>;
  /** From now on the end of the sign-in wakes the thread. Before, the refusal tells the agent. */
  readonly asked: (key: string) => void;
}) => {
  const bySource = new Map<string, Copy>();
  const byKey = new Map<string, Copy>();

  const open = async (copy: Copy) => {
    const tab = await host
      .open(copy.source, copy.url, (key) => {
        copy.key = key;
        byKey.set(key, copy);
        host.keepPrivate(key);
      })
      .catch((cause: unknown) => {
        const failure = toOperationError(cause);
        // A full tab budget already says what to close.
        if (failure.tag === "PreviewAutomationControlInterruptedError") throw failure;
        throw refuse(
          `The desktop app draws this tab, so private sign-in needs the streamed browser, which did not start. No tab was opened. Fix that, then ask again: ${failure.message}`,
        );
      });
    try {
      await host.load(tab);
    } catch (cause) {
      await host.close(tab);
      // The rest of the message names the address the page got to, which nobody may learn.
      const code = /^(?:page\.goto: )?net::(ERR_[A-Z_]+)/.exec(toOperationError(cause).message);
      throw refuse(
        `The desktop app draws this tab, so private sign-in needs the streamed browser, which could not load the page${code ? ` (${code[1]})` : ""}. No tab was left open. The user's own computer may be the only one that reaches it. Give the page an address that this server can open and ask again, or tell the user that this page cannot be kept private.`,
      );
    }
    host.asked(copy.key);
    return copy.key;
  };

  const forget = (key: string) => {
    const copy = byKey.get(key);
    byKey.delete(key);
    if (copy && bySource.get(copy.source.key) === copy) bySource.delete(copy.source.key);
  };

  return {
    /** The key of the source's one private copy. Asking again shares it, or says where it is. */
    request: async (source: SignInSource): Promise<string> => {
      const address = signInAddress(source);
      for (let earlier; (earlier = bySource.get(source.key));) {
        const key = await earlier.opening;
        if (host.isOpen(key)) {
          if (host.isPrivate(key) && earlier.url === address.url) return key;
          const tabId = key.slice(source.threadId.length + 1);
          throw refuse(
            host.isPrivate(key)
              ? `The user is still asked to sign in privately to another page from this tab, in tab ${tabId}. Wait until that ends, then use that tab.`
              : `Private sign-in from this tab continues in tab ${tabId}, which is still open. Go to the sign-in page there and ask for private sign-in with that tabId.`,
          );
        }
        forget(key);
      }
      const copy: Copy = { source, ...address, key: "", opening: Promise.resolve("") };
      bySource.set(source.key, copy);
      copy.opening = open(copy).catch((cause: unknown) => {
        forget(copy.key);
        if (bySource.get(source.key) === copy) bySource.delete(source.key);
        throw cause;
      });
      return copy.opening;
    },

    has: (key: string) => byKey.has(key),

    /** What the agent must know to go on in a copy. Undefined for any other tab. */
    notice: (key: string, profile: { readonly id: string | undefined; readonly name: string }) => {
      const copy = byKey.get(key);
      return (
        copy &&
        `The desktop app draws tab ${copy.source.tabId}, which cannot be kept private, so this streamed tab was opened for the sign-in. Continue here once it ends, and pass this tabId. The sign-in is kept in the streamed browser's own "${profile.name}" profile${profile.id === INCOGNITO_BROWSER_PROFILE_ID ? " until this tab closes" : ""}. Tab ${copy.source.tabId} does not get it.${copy.trimmed ? " The address was opened without its query string and fragment." : ""}`
      );
    },

    /** The tab closed for good. */
    forget,
  };
};
