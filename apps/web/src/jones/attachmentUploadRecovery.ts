import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession, readPreparedConnection } from "../state/session";

// Only the upload side can distinguish a fast refusal from losing the reply
// after the server took the bytes. Reuse the same mint once in the former case.
export const transferWithRefusalRetry = Effect.fn("WebAttachmentUploads.transfer")(function* <E>(
  send: (canRetry: boolean) => Effect.Effect<void | "refused", E>,
) {
  if ((yield* send(true)) === "refused") {
    yield* Effect.sleep(350);
    yield* send(false);
  }
});

export function watchUploadOrigin(environmentId: EnvironmentId, onRecovery: () => void) {
  const atom = environmentSession.preparedConnectionValueAtom(environmentId);
  let previous = readPreparedConnection(environmentId)?.httpBaseUrl;
  return appAtomRegistry.subscribe(atom, () => {
    const current = readPreparedConnection(environmentId)?.httpBaseUrl;
    const recovered = current !== undefined && current !== previous;
    previous = current;
    if (recovered) onRecovery();
  });
}
