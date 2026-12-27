import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { grantPreviewPermissions } from "../../preview/ServerBrowserContexts.ts";
import { ServerBrowserContextsProvider } from "../../preview/ServerBrowser.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { EngineContexts } from "./EngineContexts.ts";
import { findInstalledChrome, presentEngine } from "./installedChrome.ts";

/** Lets server browser tabs use the Google Chrome installed on this computer, off by default. */
export const layer = Layer.effect(
  ServerBrowserContextsProvider,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const platform = yield* HostProcess.Platform;
    const context = yield* Effect.context<never>();
    // Unreadable settings count as off.
    const useInstalledChrome = settings.getSettings.pipe(
      Effect.map((current) => current.serverBrowserUseInstalledChrome),
      Effect.orElseSucceed(() => false),
    );
    return {
      create: (options, profile) =>
        new EngineContexts(options, {
          profile,
          useInstalledChrome: () => Effect.runPromiseWith(context)(useInstalledChrome),
          find: () => findInstalledChrome(platform),
          onFolderError: (cause) =>
            Effect.runForkWith(context)(
              Effect.logWarning("Could not prepare the Managed Chrome folder.", { cause }),
            ),
          onMissing: () =>
            Effect.runForkWith(context)(
              Effect.logWarning(
                "Google Chrome was not found, so this browser tab uses the built-in browser.",
              ),
            ),
        }),
      grantPreviewPermissions,
      presentAsChrome: presentEngine,
    };
  }),
);
