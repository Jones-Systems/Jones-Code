import { useAtomValue } from "@effect/atom-react";
import {
  createSidebarProfilesController,
  createSidebarProfilesRpcTransport,
  type SidebarProfilesConnection,
  type SidebarProfilesState,
} from "@t3tools/client-runtime/jones/sidebarProfiles";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import {
  SidebarProfilesSnapshot,
  type SidebarProfile,
} from "@t3tools/contracts/jones/sidebarProfiles";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { hiddenSidebarRowsAtom, setSidebarRowShown } from "../sidebarBottomBar/rows";
import { randomUUID, writerOrigin } from "../workstreams/writerIdentity";

export const SELECTED_SIDEBAR_PROFILE_KEY = "jones:sidebar:profile";
const cacheKey = (environmentId: string) => `jones.sidebar-profiles.snapshot.v1:${environmentId}`;
const decodeCache = Schema.decodeUnknownSync(Schema.fromJsonString(SidebarProfilesSnapshot));

const clients = new Map<string, { generation: string | number; client: WsRpcProtocolClient }>();
const transport = createSidebarProfilesRpcTransport((connection) => {
  const entry = clients.get(connection.environmentId);
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- The controller sends writes only to environments bound as writable.
  return entry?.generation === connection.generation ? entry.client : undefined;
});

export const sidebarProfilesController = createSidebarProfilesController({
  registry: appAtomRegistry,
  origin: writerOrigin(),
  randomUUID,
  transport: {
    ...transport,
    subscribe: (connection, onSnapshot) =>
      transport.subscribe(connection, (snapshot) => {
        onSnapshot(snapshot);
        try {
          localStorage.setItem(cacheKey(connection.environmentId), JSON.stringify(snapshot));
        } catch {
          /* The cache only avoids a flash of unfiltered rows while connecting. */
        }
      }),
  },
});

export function bindSidebarProfiles(
  connections: readonly SidebarProfilesConnection[],
  resolveClient: (connection: SidebarProfilesConnection) => WsRpcProtocolClient | undefined,
): void {
  clients.clear();
  for (const connection of connections) {
    const client = resolveClient(connection);
    if (client)
      clients.set(connection.environmentId, { generation: connection.generation, client });
  }
  sidebarProfilesController.setEnvironments(connections);
  for (const { environmentId } of connections) {
    try {
      const raw = localStorage.getItem(cacheKey(environmentId));
      if (raw) sidebarProfilesController.loadCache(decodeCache(raw));
    } catch {
      /* Ignore malformed display caches. */
    }
  }
}

const selectedProfileIdAtom = Atom.writable<string | null, string | null>(
  () => {
    try {
      return localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);
    } catch {
      return null;
    }
  },
  (ctx, id) => {
    try {
      if (id === null) localStorage.removeItem(SELECTED_SIDEBAR_PROFILE_KEY);
      else localStorage.setItem(SELECTED_SIDEBAR_PROFILE_KEY, id);
    } catch {
      /* The choice still applies until this window reloads. */
    }
    ctx.setSelf(id);
  },
).pipe(Atom.keepAlive);

/**
 * The selected profile, or null for All. An unknown ID reads as All but stays stored, so a choice
 * survives a start before the profiles have loaded, and hiding the row of circles.
 */
const activeSidebarProfileAtom = Atom.make((get): SidebarProfile | null => {
  if (get(hiddenSidebarRowsAtom).includes("profiles")) return null;
  const id = get(selectedProfileIdAtom);
  return get(sidebarProfilesController.state).profiles.find((profile) => profile.id === id) ?? null;
}).pipe(Atom.keepAlive);

export const readSidebarProfiles = (): SidebarProfilesState =>
  appAtomRegistry.get(sidebarProfilesController.state);
export const readActiveSidebarProfile = (): SidebarProfile | null =>
  appAtomRegistry.get(activeSidebarProfileAtom);
export const useSidebarProfiles = () => useAtomValue(sidebarProfilesController.state);
export const useActiveSidebarProfile = () => useAtomValue(activeSidebarProfileAtom);
/** Whether there are profiles to choose, or a server that can store the first one. */
export const useSidebarProfilesOffered = (): boolean => {
  const { profiles, supported, canEdit } = useSidebarProfiles();
  return supported && (profiles.length > 0 || canEdit);
};

/** The profile the sidebar around the lists still renders for, while a prepared list slides in. */
const heldProfileAtom = Atom.make<{ readonly id: string | null } | null>(null).pipe(Atom.keepAlive);
const listedSidebarProfileAtom = Atom.make((get): SidebarProfile | null => {
  if (get(hiddenSidebarRowsAtom).includes("profiles")) return null;
  const held = get(heldProfileAtom);
  if (held === null) return get(activeSidebarProfileAtom);
  return (
    get(sidebarProfilesController.state).profiles.find((profile) => profile.id === held.id) ?? null
  );
}).pipe(Atom.keepAlive);
/**
 * The selected profile for the sidebar's expensive render. It follows the selection only once a
 * prepared list is on screen, so that render cannot delay the switch the owner sees.
 */
export const useListedSidebarProfile = () => useAtomValue(listedSidebarProfileAtom);

/** Shows a prepared list at once and later calls `renderListedProfile`; false if none is ready. */
type ProfilePager = (id: string | null) => boolean;
let pager: ProfilePager | null = null;
export function registerProfilePager(next: ProfilePager): () => void {
  pager = next;
  return () => {
    if (pager === next) pager = null;
  };
}

/** Lets the sidebar render for the selected profile, once its list is on screen. */
export function renderListedProfile(): void {
  const held = appAtomRegistry.get(heldProfileAtom);
  if (held === null) return;
  appAtomRegistry.set(heldProfileAtom, null);
  moveEmptyDrafts(held.id, readActiveSidebarProfile()?.id ?? null);
}

export type SwitchDirection = "back" | "forward";
export interface SidebarProfileSwitch {
  readonly sequence: number;
  readonly direction: SwitchDirection;
}
/** The latest switch the owner made; the sidebar animates each new sequence number once. */
export const sidebarProfileSwitchAtom = Atom.make<SidebarProfileSwitch>({
  sequence: 0,
  direction: "forward",
}).pipe(Atom.keepAlive);

/** Circle order: All first, then profiles left to right. */
const profileOrder = (): readonly (string | null)[] => [
  null,
  ...readSidebarProfiles().profiles.map((profile) => profile.id),
];

export function selectSidebarProfile(id: string | null, direction?: SwitchDirection): void {
  const from = readActiveSidebarProfile()?.id ?? null;
  const held = from !== id && pager?.(id) === true;
  // Hold before selecting, or the sidebar would render for the new profile first.
  if (held && appAtomRegistry.get(heldProfileAtom) === null)
    appAtomRegistry.set(heldProfileAtom, { id: from });
  appAtomRegistry.set(selectedProfileIdAtom, id);
  if (from === id) return;
  if (!held) {
    renderListedProfile();
    moveEmptyDrafts(from, id);
  }
  const order = profileOrder();
  const previous = appAtomRegistry.get(sidebarProfileSwitchAtom);
  appAtomRegistry.set(sidebarProfileSwitchAtom, {
    sequence: previous.sequence + 1,
    direction: direction ?? (order.indexOf(id) < order.indexOf(from) ? "back" : "forward"),
  });
}

/** Shows or hides the row of circles. Hidden reads as All, and showing it restores the choice. */
export function showSidebarProfiles(shown: boolean): void {
  const from = readActiveSidebarProfile()?.id ?? null;
  setSidebarRowShown("profiles", shown);
  const to = readActiveSidebarProfile()?.id ?? null;
  if (from !== to) moveEmptyDrafts(from, to);
}

/** An open new thread nobody has typed in follows the switch, unless the owner chose otherwise. */
function moveEmptyDrafts(from: string | null, to: string | null): void {
  if (from === to) return;
  const store = useComposerDraftStore.getState();
  for (const [key, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (
      draft.promotedTo == null &&
      draft.retained !== true &&
      !draft.newThreadWorkstreamId &&
      (draft.newThreadProfileId ?? null) === from &&
      !composerDraftHasUserContent(store.draftsByThreadKey[key])
    )
      store.setNewThreadProfile(key as DraftId, to);
  }
}

/** One step along the circles. Past the last profile comes All; before All comes the last one. */
export function adjacentSidebarProfileId(direction: SwitchDirection): string | null {
  const order = profileOrder();
  const from = order.indexOf(readActiveSidebarProfile()?.id ?? null);
  return order[(from + (direction === "forward" ? 1 : -1) + order.length) % order.length] ?? null;
}

export function stepSidebarProfile(direction: SwitchDirection): void {
  selectSidebarProfile(adjacentSidebarProfileId(direction), direction);
}
