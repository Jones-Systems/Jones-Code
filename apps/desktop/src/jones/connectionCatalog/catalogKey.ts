import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";

const PROBE = "jones-code-connection-catalog-probe";

type SafeStorage = Pick<
  ElectronSafeStorage.ElectronSafeStorage["Service"],
  "isEncryptionAvailable" | "encryptString" | "decryptString"
>;

/**
 * Tells a lost key from one that cannot be read right now. Electron reports both as the same
 * decrypt failure. When the keychain is locked or access was refused, safe storage has no key
 * and cannot protect a new value either. When the keychain entry was lost, Electron made a new
 * key that works for new values, so only then is the saved catalog gone for good.
 */
export const safeStorageKeyIsUsable = Effect.fn("desktop.connectionCatalog.safeStorageKeyIsUsable")(
  function* (safeStorage: SafeStorage) {
    return yield* Effect.gen(function* () {
      if (!(yield* safeStorage.isEncryptionAvailable)) return false;
      return (yield* safeStorage.decryptString(yield* safeStorage.encryptString(PROBE))) === PROBE;
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

/**
 * Remembers that the last read could not open a catalog that is still on disk. The renderer then
 * works from an empty list, and saving changes made to that list would erase the real catalog.
 */
export const makeWithheldCatalog = Effect.gen(function* () {
  const withheld = yield* Ref.make(false);
  return {
    isWithheld: Ref.get(withheld),
    withhold: (catalogPath: string) =>
      Ref.getAndSet(withheld, true).pipe(
        Effect.flatMap((already) =>
          already
            ? Effect.void
            : Effect.logWarning(
                "The saved connections are unreadable while secure storage is unavailable. They stay on disk, and nothing replaces them.",
                { catalogPath },
              ),
        ),
      ),
    release: Ref.set(withheld, false),
  };
});
