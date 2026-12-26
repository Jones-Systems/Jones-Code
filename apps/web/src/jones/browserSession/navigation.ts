import type {
  PreviewStreamControl,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { navigationBlockReason } from "./sessionState";

type Navigation = Extract<PreviewStreamInput, { type: "navigate" | "reload" | "stopLoading" }>;

/** Wait for a grant on this connection. Never replay an old command on a later grant. */
export function createBrowserNavigation() {
  let pending: ((control: PreviewStreamControl | null) => void) | null = null;
  return {
    controlChanged(control: PreviewStreamControl | null) {
      pending?.(control);
    },
    run(
      control: PreviewStreamControl | null,
      send: (input: PreviewStreamInput) => boolean,
      command: Navigation,
    ): Promise<boolean> {
      if (pending || !control || navigationBlockReason(control)) return Promise.resolve(false);
      if (control.controller === "you") return Promise.resolve(send(command));
      return new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => finish(null), 5000);
        const finish = (next: PreviewStreamControl | null) => {
          clearTimeout(timeout);
          pending = null;
          resolve(next?.controller === "you" && !navigationBlockReason(next) && send(command));
        };
        pending = finish;
        if (!send({ type: "takeControl" })) finish(null);
      });
    },
  };
}
