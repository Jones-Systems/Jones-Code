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
  (ctx, id) => ctx.setSelf(id),
).pipe(Atom.keepAlive);

/**
 * The selected profile, or null for All. An unknown ID reads as All but stays stored, so a choice
 * survives a start before the profiles have loaded.
 */
const activeSidebarProfileAtom = Atom.make((get): SidebarProfile | null => {
  const id = get(selectedProfileIdAtom);
  return get(sidebarProfilesController.state).profiles.find((profile) => profile.id === id) ?? null;
}).pipe(Atom.keepAlive);

export const readSidebarProfiles = (): SidebarProfilesState =>
  appAtomRegistry.get(sidebarProfilesController.state);
export const readActiveSidebarProfile = (): SidebarProfile | null =>
  appAtomRegistry.get(activeSidebarProfileAtom);
export const useSidebarProfiles = () => useAtomValue(sidebarProfilesController.state);
export const useActiveSidebarProfile = () => useAtomValue(activeSidebarProfileAtom);

/** The profile the sidebar around the lists still renders for, while a prepared list slides in. */
const heldProfileAtom = Atom.make<{
  readonly id: string | null;
  readonly displayedId: string | null;
  readonly choice: number;
} | null>(null).pipe(Atom.keepAlive);
const listedSidebarProfileAtom = Atom.make((get): SidebarProfile | null => {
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

type ProfilePager = {
  readonly currentId: () => string | null | undefined;
  /** Shows a prepared list and later calls `renderListedProfile`; false if none is ready. */
  readonly show: (id: string | null) => boolean;
};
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

// Re-selecting a circle still overrides a temporary profile reveal for the open route.
const sidebarProfileChoiceAtom = Atom.make(0).pipe(Atom.keepAlive);
export const useSidebarProfileChoice = () => useAtomValue(sidebarProfileChoiceAtom);
const listedSidebarProfileChoiceAtom = Atom.make(
  (get) => get(heldProfileAtom)?.choice ?? get(sidebarProfileChoiceAtom),
).pipe(Atom.keepAlive);
/** The list learns about a manual choice once the prepared pane is on screen. */
export const useListedSidebarProfileChoice = () => useAtomValue(listedSidebarProfileChoiceAtom);

export function readSidebarProfileNavigation() {
  return {
    choice: appAtomRegistry.get(sidebarProfileChoiceAtom),
    heldDisplay: appAtomRegistry.get(heldProfileAtom)?.displayedId,
    selectedId: readActiveSidebarProfile()?.id ?? null,
  };
}

export type SwitchDirection = "back" | "forward";
export interface SidebarProfileSwitch {
  readonly sequence: number;
  readonly direction: SwitchDirection;
}
/** The latest visible switch; the sidebar shows its label once per sequence number. */
export const sidebarProfileSwitchAtom = Atom.make<SidebarProfileSwitch>({
  sequence: 0,
  direction: "forward",
}).pipe(Atom.keepAlive);

/** Circle order: All first, then profiles left to right. */
const profileOrder = (): readonly (string | null)[] => [
  null,
  ...readSidebarProfiles().profiles.map((profile) => profile.id),
];

export function directionBetweenProfiles(from: string | null, to: string | null): SwitchDirection {
  const order = profileOrder();
  return order.indexOf(to) < order.indexOf(from) ? "back" : "forward";
}

export function announceSidebarProfileSwitch(direction: SwitchDirection): void {
  appAtomRegistry.update(sidebarProfileSwitchAtom, ({ sequence }) => ({
    sequence: sequence + 1,
    direction,
  }));
}

function displayedSidebarProfileId(): string | null {
  const id = pager?.currentId();
  return id === undefined ? (readActiveSidebarProfile()?.id ?? null) : id;
}

export function selectSidebarProfile(id: string | null, direction?: SwitchDirection): void {
  const saved = readActiveSidebarProfile()?.id ?? null;
  const from = displayedSidebarProfileId();
  const held = from !== id && pager?.show(id) === true;
  Atom.batch(() => {
    // Hold before selecting, or the sidebar would render for the new profile first.
    if (held && appAtomRegistry.get(heldProfileAtom) === null)
      appAtomRegistry.set(heldProfileAtom, {
        id: saved,
        displayedId: from,
        choice: appAtomRegistry.get(sidebarProfileChoiceAtom),
      });
    appAtomRegistry.update(sidebarProfileChoiceAtom, (sequence) => sequence + 1);
    try {
      if (id === null) localStorage.removeItem(SELECTED_SIDEBAR_PROFILE_KEY);
      else localStorage.setItem(SELECTED_SIDEBAR_PROFILE_KEY, id);
    } catch {
      /* The choice still applies until this window reloads. */
    }
    appAtomRegistry.set(selectedProfileIdAtom, id);
    if (!held && from !== id) renderListedProfile();
    if (!held && appAtomRegistry.get(heldProfileAtom) === null) moveEmptyDrafts(saved, id);
    if (from !== id) announceSidebarProfileSwitch(direction ?? directionBetweenProfiles(from, id));
  });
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
  const from = order.indexOf(displayedSidebarProfileId());
  return order[(from + (direction === "forward" ? 1 : -1) + order.length) % order.length] ?? null;
}

export function stepSidebarProfile(direction: SwitchDirection): void {
  selectSidebarProfile(adjacentSidebarProfileId(direction), direction);
}

/** Reconcile with shared storage when deletion finishes, since another window can pick a profile. */
export function clearDeletedSidebarProfile(id: string): void {
  let saved = appAtomRegistry.get(selectedProfileIdAtom);
  try {
    saved = localStorage.getItem(SELECTED_SIDEBAR_PROFILE_KEY);
    if (saved === id) localStorage.removeItem(SELECTED_SIDEBAR_PROFILE_KEY);
  } catch {
    /* The in-window choice still works when storage is unavailable. */
  }
  appAtomRegistry.set(selectedProfileIdAtom, saved === id ? null : saved);
}
