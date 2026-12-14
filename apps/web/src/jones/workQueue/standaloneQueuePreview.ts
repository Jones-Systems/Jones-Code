import { isElectron } from "../../env";
import { isHostedStaticApp } from "../../hostedPairing";

export const STANDALONE_QUEUE_PREVIEW_PATH = "/work-queue";

function opensOnStandaloneQueuePreview(): boolean {
  return (
    !isElectron &&
    typeof window !== "undefined" &&
    window.location?.pathname === STANDALONE_QUEUE_PREVIEW_PATH &&
    isHostedStaticApp()
  );
}

// Only a document that the hosted app opens on /work-queue shows the sample queue. It stays until
// the app leaves that path, so a later visit through the sidebar opens live Prompts.
let previewActive = opensOnStandaloneQueuePreview();

/** Whether /work-queue shows the hosted sample queue, without the app shell. */
export function isStandaloneQueuePreview(pathname: string): boolean {
  if (pathname !== STANDALONE_QUEUE_PREVIEW_PATH) previewActive = false;
  return previewActive;
}
