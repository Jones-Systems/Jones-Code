import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

export const randomUUID = () =>
  Effect.runSync(
    Effect.provide(
      SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4())),
      SecureRandom.layerWebCrypto,
    ),
  );

/** Identifies this client as the author of shared Workstream and profile records. */
export function writerOrigin() {
  const key = "jones.personal-workstreams.origin.v1";
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saved))
      return saved;
    const value = randomUUID();
    localStorage.setItem(key, value);
    return value;
  } catch {
    return randomUUID();
  }
}
