import * as Effect from "effect/Effect";

import { lookupActiveMcpCredential } from "../../mcp/McpSessionRegistry.ts";
import { BrowserControlInterrupted, type SessionControl } from "../../preview/SessionControl.ts";

interface HandoffState {
  /** The agent session that owns the tab ended, as of the thread's last browser call. */
  ownerEnded: boolean;
  /** The tab passed from an agent session that ended to a later one of the same thread. */
  inherited: boolean;
  /** Per agent session, the control generation its last snapshot showed. */
  readonly seen: Map<string, number>;
}

/** An agent session is `<environment>\0<provider session>\0<thread>`, as the preview broker names it. */
const parseAgentSession = (agentSessionId: string) => {
  const [environmentId, providerSessionId, threadId] = agentSessionId.split("\u0000");
  return providerSessionId && threadId ? { environmentId, providerSessionId, threadId } : null;
};

const isActive = (session: { readonly providerSessionId: string; readonly threadId: string }) =>
  lookupActiveMcpCredential(session.providerSessionId).pipe(
    Effect.map((scope) => scope?.thread.threadId === session.threadId),
  );

/**
 * Whether `callerId` may take over what `ownerId` owned: both are agent sessions of one thread,
 * and only the caller is still active. A thread holds one MCP credential at a time and a new
 * session revokes the last one, so an owner without a credential can no longer reach the browser.
 */
const succeeds = Effect.fnUntraced(function* (callerId: string, ownerId: string) {
  const caller = parseAgentSession(callerId);
  const owner = parseAgentSession(ownerId);
  if (
    !caller ||
    !owner ||
    caller.threadId !== owner.threadId ||
    caller.environmentId !== owner.environmentId
  )
    return false;
  // Without a credential of its own, the caller may itself be the session that ended.
  return (yield* isActive(caller)) && !(yield* isActive(owner));
});

/**
 * Lets a thread's current agent continue in a browser tab after a person used it, or after the
 * agent session that owned it ended, but only once it has seen the page as it is now.
 */
export const makeTabHandoff = () => {
  const states = new WeakMap<SessionControl, HandoffState>();
  // By tab key rather than control, so they outlast a page that crashed and was opened again.
  const personOpened = new Set<string>();
  const started = new Set<string>();
  const stateOf = (control: SessionControl) => {
    let state = states.get(control);
    if (!state)
      states.set(control, (state = { ownerEnded: false, inherited: false, seen: new Map() }));
    return state;
  };

  const needsSnapshot = (control: SessionControl, agentId: string | undefined) => {
    const { inherited, seen } = stateOf(control);
    return (
      (inherited || control.generation > 0) &&
      (!agentId || seen.get(agentId) !== control.generation)
    );
  };

  return {
    /** Updates `ownerEnded` for the tabs a caller is about to be told about. */
    refresh: Effect.fn("TabHandoff.refresh")(function* (
      controls: ReadonlyArray<SessionControl>,
      callerId: string | undefined,
    ) {
      if (callerId === undefined) return;
      for (const control of controls) {
        const ownerId = control.agentId;
        if (ownerId !== null && ownerId !== callerId)
          stateOf(control).ownerEnded = yield* succeeds(callerId, ownerId);
      }
    }),

    ownerEnded: (control: SessionControl) => stateOf(control).ownerEnded,

    /** Read-only eligibility check. A refused action must leave the tab with its current owner. */
    succeeds,

    /** Hands a tab whose agent session ended to `callerId`. Never while a person has control. */
    claim: Effect.fn("TabHandoff.claim")(function* (control: SessionControl, callerId: string) {
      const ownerId = control.agentId;
      if (ownerId === null || ownerId === callerId || control.controller !== null) return;
      if (!(yield* succeeds(callerId, ownerId)) || !control.inherit(ownerId, callerId)) return;
      const state = stateOf(control);
      state.ownerEnded = false;
      state.inherited = true;
    }),

    /** Records that a snapshot showed `agentId` the page as of `generation`. */
    saw: (control: SessionControl, agentId: string | undefined, generation: number) => {
      if (agentId !== undefined) stateOf(control).seen.set(agentId, generation);
    },

    needsSnapshot,

    /** Refuses an agent that has not looked at the page since a person or another agent had it. */
    assertSeen: (control: SessionControl, agentId: string) => {
      if (needsSnapshot(control, agentId)) throw new BrowserControlInterrupted();
    },

    /** Records that a person's own click opened this tab, even when an agent owns it. */
    openedByPerson: (tabKey: string) => void personOpened.add(tabKey),

    /** An agent acted in the tab, so a person who looks at it now is not the one opening it. */
    acted: (tabKey: string) => void started.add(tabKey),

    /**
     * Whether a viewer that just attached takes control without asking. Only the first look at a
     * tab a person opened does: until then an agent could act in a page the person just opened.
     * Looking at an agent's tab, or returning to any tab, leaves control where it is.
     */
    takesControlOnAttach: (tabKey: string, control: SessionControl) => {
      const first = !started.has(tabKey);
      started.add(tabKey);
      return (
        control.controller === null &&
        (control.held || (first && (control.agentId === null || personOpened.has(tabKey))))
      );
    },

    /** The tab closed for good. */
    forget: (tabKey: string) => {
      personOpened.delete(tabKey);
      started.delete(tabKey);
    },
  };
};

/** Adopted popups reserve their share synchronously, before publication can
 * suspend. A failed adoption returns that share just like a closed page. */
export class IsolatedContext {
  private pages = 0;
  private readonly close: () => Promise<void>;

  constructor(close: () => Promise<void>) {
    this.close = close;
  }

  retain() {
    this.pages++;
    let returned = false;
    return async () => {
      if (returned) return;
      returned = true;
      if (--this.pages === 0) await this.close();
    };
  }
}
