import * as NodeModule from "node:module";

// formatBytes reads the app's formatting locale from the web i18n runtime, whose imports reach
// the browser settings store and cannot load on plain Node. These suites run without installed
// dependencies, so they resolve that one import to this module and format in a fixed locale.
/** @public Imported by formatBytes.ts through the resolve hook below, which knip cannot see. */
export const getFormattingLocale = () => "en-US";

export function pinStandaloneFormattingLocale() {
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "../i18n/runtime" &&
        context.parentURL?.endsWith("/apps/web/src/lib/formatBytes.ts")
      ) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
