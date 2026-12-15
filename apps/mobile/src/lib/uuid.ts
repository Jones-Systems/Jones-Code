import * as Crypto from "expo-crypto";

export const uuidv4 = () => Crypto.randomUUID();

// Jones: the queued-launch outbox names temporary worktree branches on the client, which older
// Jones servers expect; upstream removed this when its server began naming them.
export const randomHex = (byteLength: number): string =>
  Array.from(Crypto.getRandomBytes(byteLength), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
