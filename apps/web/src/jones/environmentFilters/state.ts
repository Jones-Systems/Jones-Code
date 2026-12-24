import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { hiddenSidebarRowsAtom } from "../sidebarBottomBar/rows";
import {
  DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS,
  SIDEBAR_ENVIRONMENT_FILTERS,
  type SidebarEnvironmentFilters,
} from "./model";

export const SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY = "jones:sidebar:environment-filters";

const StoredEnvironmentFiltersSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeStoredEnvironmentFilters = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredEnvironmentFiltersSchema),
);

function defaultSessionStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isDefaultEnvironmentFilters(filters: SidebarEnvironmentFilters): boolean {
  return SIDEBAR_ENVIRONMENT_FILTERS.every(
    (label) => filters[label] === DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS[label],
  );
}

export function readSessionSidebarEnvironmentFilters(
  storage: Pick<Storage, "getItem"> | null = defaultSessionStorage(),
): SidebarEnvironmentFilters {
  if (!storage) return DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS;
  try {
    const raw = storage.getItem(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY);
    if (raw === null) return DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS;
    const parsed = decodeStoredEnvironmentFilters(raw);
    const next = { ...DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS };
    for (const label of SIDEBAR_ENVIRONMENT_FILTERS) {
      const value = parsed[label];
      if (typeof value === "boolean") {
        next[label] = value;
      }
    }
    return isDefaultEnvironmentFilters(next) ? DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS : next;
  } catch {
    return DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS;
  }
}

function writeSessionSidebarEnvironmentFilters(
  filters: SidebarEnvironmentFilters,
  storage: Pick<Storage, "setItem" | "removeItem"> | null = defaultSessionStorage(),
): void {
  if (!storage) return;
  try {
    if (isDefaultEnvironmentFilters(filters)) {
      storage.removeItem(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY);
    } else {
      storage.setItem(SIDEBAR_ENVIRONMENT_FILTERS_SESSION_KEY, JSON.stringify(filters));
    }
  } catch {
    // Ignore storage access errors so filtering remains usable in restricted contexts.
  }
}

// Keep this renderer-session preference across route unmounts and same-window reloads.
export const sidebarEnvironmentFiltersAtom = Atom.writable(
  () => readSessionSidebarEnvironmentFilters(),
  (ctx, value: SidebarEnvironmentFilters) => {
    writeSessionSidebarEnvironmentFilters(value);
    ctx.setSelf(value);
  },
).pipe(Atom.keepAlive);

/** The filters in effect. Hiding their row turns them off; the choice returns with the row. */
export const activeSidebarEnvironmentFiltersAtom = Atom.make((get) =>
  get(hiddenSidebarRowsAtom).includes("environmentFilters")
    ? DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS
    : get(sidebarEnvironmentFiltersAtom),
);
