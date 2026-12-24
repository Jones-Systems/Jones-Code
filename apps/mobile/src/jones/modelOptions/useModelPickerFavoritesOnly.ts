import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";

import type { ModelOption } from "../../lib/modelOptions";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Persist which rail the mobile model picker opens on: `true` opens Favorites, `false` opens the
 * applied model's provider, and `undefined` (never chosen) keeps upstream's default.
 */
export function useModelPickerFavoritesOnly() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [favoritesFilter, setFavoritesFilter] = useState<boolean | undefined>();
  const favoritesOnly =
    favoritesFilter ??
    (AsyncResult.isSuccess(preferences) ? preferences.value.modelPickerFavoritesOnly : undefined);

  const setFavoritesOnly = (nextFavoritesOnly: boolean) => {
    if (nextFavoritesOnly === favoritesOnly) return;
    setFavoritesFilter(nextFavoritesOnly);
    void savePreferences({ modelPickerFavoritesOnly: nextFavoritesOnly });
  };

  return [favoritesOnly, setFavoritesOnly] as const;
}

/** A favorite the picker can still apply: not retired and not unavailable. */
export function isUsableFavorite(option: ModelOption): boolean {
  return option.isRetired !== true && option.isUnavailable !== true;
}

/**
 * The rail the picker opens on before the user picks one in this session. When every saved
 * favorite is retired or unavailable, Favorites falls back to the applied provider for this
 * session only; the saved preference is left as it is.
 */
export function resolveInitialModelPickerRail(input: {
  readonly savedFavoritesOnly: boolean | undefined;
  readonly favorites: ReadonlyArray<ModelOption>;
  readonly favoritesRail: string;
  readonly appliedProviderRail: string;
}): string {
  const hasUsableFavorites = input.favorites.some(isUsableFavorite);
  if (input.savedFavoritesOnly === false) return input.appliedProviderRail;
  if (input.savedFavoritesOnly === true) {
    return hasUsableFavorites ? input.favoritesRail : input.appliedProviderRail;
  }
  // Upstream default: Favorites whenever it lists a model.
  return input.favorites.length > 0 ? input.favoritesRail : input.appliedProviderRail;
}
