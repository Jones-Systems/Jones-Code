/**
 * Whether a private sign-in is on screen. Keys and pastes that miss its page must then go nowhere:
 * they are often a password, and the composer would keep it and could send it to the agent.
 */
export const isPrivateSignInShown = (doc: Document): boolean =>
  [...doc.querySelectorAll("[data-private-sign-in]")].some((bar) =>
    bar.checkVisibility({ visibilityProperty: true }),
  );
