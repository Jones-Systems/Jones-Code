import { isElectron } from "./env";
import { isHostedStaticApp } from "./hostedPairing";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
const standaloneQueue =
  !isElectron &&
  typeof window !== "undefined" &&
  window.location?.pathname === "/work-queue" &&
  isHostedStaticApp();

export const boot = (
  standaloneQueue ? import("./workQueuePreview") : import("./main").then(({ startup }) => startup)
).catch((error: unknown) => {
  if (!chunkLoadState.reloadScheduled) showBootError(error);
});
