import { memo, startTransition, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import {
  adjacentSidebarProfileId,
  announceSidebarProfileSwitch,
  directionBetweenProfiles,
  registerProfilePager,
  renderListedProfile,
  stepSidebarProfile,
  useSidebarProfiles,
  type SwitchDirection,
} from "./state";
import { registerSidebarSwipe } from "./swipe";

type ProfileId = string | null;
type Position = { top: number; key?: string; offset?: number };
const positions = new WeakMap<Window, Map<ProfileId, Position>>();
// The common four profiles plus All fit without evictions. Larger sets keep
// the next two targets in each direction, including the wrap from All.
const MAX_PANES = 5;
const SETTLE_MS = 140;

function remember(id: ProfileId, viewport: HTMLElement) {
  const owner = viewport.ownerDocument.defaultView;
  if (!owner || !viewport.clientHeight) return;
  const saved = positions.get(owner) ?? new Map<ProfileId, Position>();
  positions.set(owner, saved);
  const top = viewport.scrollTop;
  const position: Position = { top };
  if (top > 0) {
    const bounds = viewport.getBoundingClientRect();
    // Reading inside every skipped Workstream would materialize the whole
    // list on a deep switch. Only descend into the group at the top edge.
    let skipped: HTMLElement | undefined;
    for (const row of viewport.querySelectorAll<HTMLElement>(
      "[data-thread-item], [data-workstream-group-slot]",
    )) {
      if (skipped?.contains(row)) continue;
      const key = row.dataset.threadItem ?? row.dataset.workstreamGroupSlot;
      if (!key) continue;
      const rect = row.getBoundingClientRect();
      if (rect.top >= bounds.bottom) break;
      if (rect.bottom <= bounds.top) {
        if (!row.dataset.threadItem) skipped = row;
        continue;
      }
      if (!row.dataset.threadItem && rect.top < bounds.top) continue;
      position.key = row.dataset.threadItem ? "data-thread-item" : "data-workstream-group-slot";
      position.key = `[${position.key}="${CSS.escape(key)}"]`;
      position.offset = rect.top - bounds.top;
      break;
    }
  }
  saved.set(id, position);
}

function restore(id: ProfileId, viewport: HTMLElement) {
  const owner = viewport.ownerDocument.defaultView;
  const saved = owner && positions.get(owner)?.get(id);
  if (!saved) return;
  if (viewport.scrollTop !== saved.top) viewport.scrollTop = saved.top;
  if (!saved.key) return;
  const row = viewport.querySelector(saved.key);
  if (row && row.getClientRects().length)
    viewport.scrollTop +=
      row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - (saved.offset ?? 0);
}

const viewportOf = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

type Pane = { id: ProfileId; host: HTMLDivElement };

const MountedPane = memo(function MountedPane({
  id,
  register,
  children,
  active,
  searching,
}: {
  id: ProfileId;
  register: (pane: Pane) => () => void;
  children: (id: ProfileId, selected: boolean) => ReactNode;
  active: boolean;
  searching: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register a committed scroll container before its parent selects it
  useLayoutEffect(() => register({ id, host: host.current! }), [id, register]);
  return (
    <div
      ref={host}
      data-profile-pane={id ?? ""}
      data-profile-search={searching ? "" : undefined}
      inert={!active}
      aria-hidden={!active || undefined}
      className="absolute inset-0 flex min-h-0 flex-col [contain:layout_paint] [&[data-profile-hidden]:not([data-profile-moving])]:opacity-0 [&_[data-slot=scroll-area-viewport]]:will-change-transform [&>div]:overflow-visible [&_[data-slot=sidebar-content]>[data-sidebar=group]:first-child]:pt-0"
    >
      {children(id, active)}
    </div>
  );
});

function createDeck() {
  const panes = new Map<ProfileId, Pane>();
  let current: Pane | undefined;
  let adjacent: Pane | undefined;
  let settling: Animation[] = [];
  let direction: SwitchDirection | undefined;
  // How far the lists already were toward `direction` when the fingers caught a moving slide.
  let caught = 0;
  // The sidebar around the lists has yet to render for `current`.
  let owesRender = false;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  // Making a list inert restyles every row in it, so that also waits for the render. Until then
  // this covers both lists, or a click would reach the invisible one.
  let shield: HTMLElement | null = null;
  const render = () => {
    clearTimeout(renderTimer);
    owesRender = false;
    renderListedProfile();
    if (shield) shield.hidden = true;
  };
  // That render blocks for tens of milliseconds, so it waits until nothing is moving. The timer
  // is a fallback for a slide: animation events stop in a hidden window.
  const scheduleRender = () => {
    clearTimeout(renderTimer);
    if (owesRender) renderTimer = setTimeout(render, SETTLE_MS * (settling.length ? 3 : 1));
  };
  const reveal = () => {
    for (const pane of panes.values())
      pane.host.toggleAttribute("data-profile-hidden", pane !== current);
  };
  const clear = () => {
    for (const animation of settling) animation.cancel();
    settling = [];
    for (const pane of [current, adjacent]) {
      if (!pane) continue;
      const viewport = viewportOf(pane.host);
      if (viewport) viewport.style.translate = "";
      delete pane.host.dataset.profileMoving;
    }

    adjacent = undefined;
    direction = undefined;
    caught = 0;
  };
  // Swiping back during a slide takes the lists from where they are, not from where they end.
  const catchSlide = (side: SwitchDirection) => {
    if (!current || !settling.length) return;
    const { host } = current;
    const x = viewportOf(host).getBoundingClientRect().left - host.getBoundingClientRect().left;
    const travelled = side === "forward" ? -x : x;
    if (travelled < 0) return;
    for (const animation of settling) animation.cancel();
    settling = [];
    direction = side;
    caught = travelled;
  };
  const settle = (commit: boolean) => {
    if (!current || !adjacent || !direction) {
      clear();
      return;
    }
    const sign = direction === "forward" ? 1 : -1;
    const pair = [current, adjacent];
    settling = pair.map(({ host }, i) => {
      const viewport = viewportOf(host);
      const end = sign * (i - (commit ? 1 : 0)) * 100;
      const from = viewport.style.translate;
      viewport.style.translate = end === 0 ? "" : `${end}%`;
      host.dataset.profileMoving = "";
      const slide = viewport.animate([{ translate: from }, { translate: `${end}%` }], {
        duration: SETTLE_MS,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
      return slide;
    });
    const last = settling[1]!;
    last.onfinish = () => {
      if (settling[1] !== last) return;
      clear();
      // Paint the settled frame first.
      if (owesRender) {
        clearTimeout(renderTimer);
        renderTimer = setTimeout(render, 16);
      }
    };
    if (commit) [current, adjacent] = [adjacent, current];
  };
  const register = (pane: Pane) => {
    panes.set(pane.id, pane);
    pane.host.toggleAttribute("data-profile-hidden", true);
    return () => {
      if (current === pane) {
        if (!pane.host.hasAttribute("data-profile-search"))
          remember(pane.id, viewportOf(pane.host));
        clear();
        current = undefined;
      } else if (adjacent === pane) clear();

      panes.delete(pane.id);
    };
  };
  return {
    register,
    currentId: () => current?.id,
    setShield(element: HTMLElement | null) {
      shield = element;
    },
    /** Moves to a prepared list without waiting for React. */
    show(id: ProfileId): boolean {
      if (!current || !panes.has(id)) return false;
      this.select(id, current.host.hasAttribute("data-profile-search"));
      owesRender = true;
      if (shield) shield.hidden = false;
      scheduleRender();
      return true;
    },
    select(id: ProfileId, searching: boolean, revealRoute = false) {
      const next = panes.get(id);
      if (!next || current === next) return;
      const old = current;
      const revealDirection = old && revealRoute ? directionBetweenProfiles(old.id, id) : null;
      if (old && !old.host.hasAttribute("data-profile-search"))
        remember(old.id, viewportOf(old.host));
      if (adjacent === next && settling.length === 0) {
        settle(true);
      } else {
        clear();
        if (!searching) restore(next.id, viewportOf(next.host));
        if (
          old &&
          revealDirection &&
          !searching &&
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
          adjacent = next;
          direction = revealDirection;
          viewportOf(old.host).style.translate = "0px";
          viewportOf(next.host).style.translate = revealDirection === "forward" ? "100%" : "-100%";
          settle(true);
        } else {
          current = next;
        }
      }
      reveal();
      if (revealDirection) {
        announceSidebarProfileSwitch(revealDirection);
        scheduleRender();
      }
    },
    follow(id: ProfileId, side: SwitchDirection, distance: number | null) {
      if (!current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      if (distance === null) {
        settle(false);
        scheduleRender();
        return;
      }
      clearTimeout(renderTimer);
      const next = panes.get(id);
      if (next && next === adjacent) catchSlide(side);
      if (settling.length || direction !== side || next !== adjacent) clear();
      direction = side;
      if (next && next !== current && !adjacent) {
        adjacent = next;
        restore(next.id, viewportOf(next.host));
        next.host.dataset.profileMoving = "";
      }
      const sign = side === "forward" ? 1 : -1;
      const viewport = viewportOf(current.host);
      const travel = Math.min(caught + distance, viewport.clientWidth);
      viewport.style.translate = `${-sign * travel}px`;
      if (adjacent)
        viewportOf(adjacent.host).style.translate = `calc(${sign * 100}% - ${sign * travel}px)`;
    },
    /** Finishes a switch that is still waiting for its render. */
    dispose() {
      clear();
      if (owesRender) render();
    },
  };
}

/** The header, search, navigation and event ownership stay with Sidebar. Only
 * windowed lists get a second home while the owner is looking at a neighbour. */
export function ProfilePanes({
  activeId,
  header,
  children,
  searching,
  revealRoute,
}: {
  activeId: ProfileId;
  header: ReactNode;
  children: (id: ProfileId, selected: boolean) => ReactNode;
  searching: boolean;
  revealRoute: boolean;
}) {
  const { profiles } = useSidebarProfiles();
  const [deck] = useState(createDeck);
  const root = useRef<HTMLDivElement>(null);
  const order: ProfileId[] = [null, ...profiles.map((p) => p.id)];
  const index = order.indexOf(activeId);
  const relative = (offset: number) =>
    order[(index + offset + order.length) % order.length] ?? null;
  const [view, setView] = useState<{ id: ProfileId; outgoing?: ProfileId }>({ id: activeId });
  const outgoingId = view.id === activeId ? view.outgoing : view.id;
  if (view.id !== activeId) setView({ id: activeId, outgoing: view.id });
  // A route can reveal a distant profile. Keep the outgoing pane for the slide within the same
  // preparation budget, after reserving an immediate neighbor on each side.
  const outgoing =
    revealRoute && outgoingId !== undefined && order.includes(outgoingId) ? [outgoingId] : [];
  const wanted = searching
    ? [activeId]
    : [
        ...new Set([activeId, relative(1), relative(-1), ...outgoing, relative(2), relative(-2)]),
      ].slice(0, MAX_PANES);
  const [prepared, setPrepared] = useState<readonly ProfileId[]>([activeId]);
  // Do not reorder the mounted DOM on every step. Moving an existing
  // scroll container can reset its offset, even if its React key is stable.
  const ready = prepared.filter((id) => wanted.includes(id));
  if (ready.length !== prepared.length || !ready.includes(activeId)) {
    if (!ready.includes(activeId)) ready.push(activeId);
    setPrepared(ready);
  }
  const pending = wanted.find((id) => !ready.includes(id));
  const prepare = useStableCallback(() =>
    setPrepared([...ready, ...(pending === undefined ? [] : [pending])]),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- let input interrupt preparation of the next complete pane
  useLayoutEffect(() => {
    if (pending === undefined) return;
    const run = () => startTransition(prepare);
    if (typeof requestIdleCallback === "undefined") {
      const timer = setTimeout(run, 32);
      return () => clearTimeout(timer);
    }
    const idle = requestIdleCallback(run, { timeout: 250 });
    return () => cancelIdleCallback(idle);
  }, [pending, prepare]);
  const follow = useStableCallback((side: SwitchDirection, distance: number | null) => {
    deck.follow(adjacentSidebarProfileId(side), side, distance);
  });
  // A manual choice can clear the reveal while the deck is already moving and React is still held.
  const selectCommitted = useStableCallback((id: ProfileId, isSearching: boolean) =>
    deck.select(id, isSearching, revealRoute),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switch the committed scroll container before route reveal's animation frame
  useLayoutEffect(() => {
    selectCommitted(activeId, searching);
  }, [activeId, searching, selectCommitted]);
  const enabled = order.length > 1;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one gesture owner for the entire sidebar
  useLayoutEffect(() => {
    const sidebar = root.current?.closest('[data-slot="sidebar"]');
    if (!sidebar || !enabled) return;
    const unregisterSwipe = registerSidebarSwipe(sidebar, { follow, step: stepSidebarProfile });
    const unregisterPager = registerProfilePager({
      currentId: deck.currentId,
      show: (id) => deck.show(id),
    });
    return () => {
      unregisterSwipe();
      unregisterPager();
      deck.dispose();
    };
  }, [deck, enabled, follow]);
  return (
    <>
      <div className="w-full shrink-0">{header}</div>
      <div
        ref={root}
        data-profile-panes={ready.length}
        className="relative min-h-0 flex-1 overflow-clip"
      >
        {ready.map((id) => (
          <MountedPane
            id={id}
            register={deck.register}
            key={JSON.stringify([searching, id])}
            active={id === activeId}
            searching={searching}
          >
            {children}
          </MountedPane>
        ))}
        <div ref={deck.setShield} hidden data-profile-shield className="absolute inset-0 z-10" />
      </div>
    </>
  );
}
