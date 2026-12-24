import type { UiVariationEntry, UiVariationId } from "@t3tools/contracts/jones/uiVariations";

const SEEN_STORAGE_KEY = "jones:ui-variations:seen-v1";
const UNSEEN_UPDATE_GRACE_MS = 5_000;

const seenListeners = new Set<() => void>();

function notifySeenListeners(): void {
  for (const listener of seenListeners) listener();
}

export function readSeenUiVariations(): Readonly<Record<string, string>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.length > 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeSeenUiVariations(next: Readonly<Record<string, string>>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
  notifySeenListeners();
}

export function markUiVariationSeen(variationId: UiVariationId, updatedAt: string): void {
  const current = readSeenUiVariations();
  if (current[variationId] === updatedAt) return;
  writeSeenUiVariations({
    ...current,
    [variationId]: updatedAt,
  });
}

export function forgetSeenUiVariation(variationId: UiVariationId): void {
  const current = readSeenUiVariations();
  if (!(variationId in current)) return;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(current)) {
    if (key !== variationId) next[key] = value;
  }
  writeSeenUiVariations(next);
}

export function hasUnseenUiVariationUpdate(
  entry: UiVariationEntry,
  seenMap: Readonly<Record<string, string>>,
): boolean {
  const updatedMs = Date.parse(entry.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;

  const seenIso = seenMap[entry.id];
  if (seenIso !== undefined) {
    const seenMs = Date.parse(seenIso);
    return Number.isFinite(seenMs) && updatedMs > seenMs;
  }

  if (entry.createdAt === null) return false;
  const createdMs = Date.parse(entry.createdAt);
  return Number.isFinite(createdMs) && updatedMs - createdMs > UNSEEN_UPDATE_GRACE_MS;
}

export function subscribeSeenUiVariations(listener: () => void): () => void {
  seenListeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      seenListeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === SEEN_STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    seenListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}
