import { getMessages, mSource, onLocaleChange, type M } from "gt-react-native";

let current: M | null = null;
let listening = false;

function refresh(): void {
  try {
    void getMessages().then(
      (resolve) => {
        current = resolve;
      },
      () => undefined,
    );
  } catch {
    // GT is not set up yet; keep the source text until it is.
  }
}

/**
 * Jones: a synchronous `m` for Jones code outside React that cannot await `getMessages()`.
 * Renders source text until the current locale loads, then follows locale changes.
 */
export const m: M = ((message, values) => {
  if (!listening) {
    listening = true;
    onLocaleChange(refresh);
    refresh();
  }
  return (current ?? mSource)(message, values);
}) as M;
