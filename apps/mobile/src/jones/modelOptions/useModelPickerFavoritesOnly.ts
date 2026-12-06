import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

/** Persist the mobile model picker's Favorites-only filter across picker opens and app launches. */
export function useModelPickerFavoritesOnly() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [favoritesFilter, setFavoritesFilter] = useState<boolean | undefined>();
  const favoritesOnly =
    favoritesFilter ??
    (AsyncResult.isSuccess(preferences) && preferences.value.modelPickerFavoritesOnly === true);

  const setFavoritesOnly = (nextFavoritesOnly: boolean) => {
    setFavoritesFilter(nextFavoritesOnly);
    void savePreferences({ modelPickerFavoritesOnly: nextFavoritesOnly });
  };

  return [favoritesOnly, setFavoritesOnly] as const;
}
