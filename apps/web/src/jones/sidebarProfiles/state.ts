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
  appAtomRegistry.set(selectedProfileIdAtom, id);
  if (from === id) return;
  moveEmptyDrafts(from, id);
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
export function stepSidebarProfile(direction: SwitchDirection): void {
  const order = profileOrder();
  const from = order.indexOf(readActiveSidebarProfile()?.id ?? null);
  const to = (from + (direction === "forward" ? 1 : -1) + order.length) % order.length;
  selectSidebarProfile(order[to] ?? null, direction);
}
