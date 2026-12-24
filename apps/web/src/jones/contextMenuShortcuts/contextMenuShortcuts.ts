import type {
  KeybindingCommand,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import { isMacPlatform } from "@t3tools/shared/keybindings";

import { effectiveShortcutsForCommand } from "../../keybindings";

const ELECTRON_NAMED_KEYS: Readonly<Record<string, string>> = {
  " ": "Space",
  "+": "Plus",
  tab: "Tab",
  capslock: "Capslock",
  numlock: "Numlock",
  scrolllock: "Scrolllock",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  enter: "Return",
  return: "Return",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  escape: "Escape",
  esc: "Escape",
  printscreen: "PrintScreen",
};

// Official Electron Accelerator punctuation tokens (excluding "+" which maps to "Plus" above).
const ELECTRON_PUNCTUATION_KEYS: ReadonlySet<string> = new Set([
  ")",
  "!",
  "@",
  "#",
  "$",
  "%",
  "^",
  "&",
  "*",
  "(",
  ":",
  ";",
  "=",
  "<",
  ",",
  "_",
  "-",
  ">",
  ".",
  "?",
  "/",
  "~",
  "`",
  "{",
  "]",
  "[",
  "|",
  "\\",
  "}",
  '"',
]);

function defaultPlatform(): string {
  return typeof navigator !== "undefined" ? navigator.platform : "";
}

function toElectronAcceleratorKey(rawKey: string): string | null {
  const lower = rawKey.toLowerCase();
  const named = ELECTRON_NAMED_KEYS[lower];
  if (named !== undefined) return named;
  if (/^[a-z0-9]$/.test(lower)) return lower.toUpperCase();
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase();
  if (ELECTRON_PUNCTUATION_KEYS.has(rawKey)) return rawKey;
  return null;
}

/**
 * Converts a resolved keybinding shortcut into an Electron accelerator string for native
 * context menu display, or `null` when Electron does not define a token for the key.
 */
export function keybindingShortcutToElectronAccelerator(
  shortcut: KeybindingShortcut,
  platform = defaultPlatform(),
): string | null {
  const key = toElectronAcceleratorKey(shortcut.key);
  if (key === null) return null;

  const useMetaForMod = isMacPlatform(platform);
  const hasCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const hasAlt = shortcut.altKey;
  const hasShift = shortcut.shiftKey;
  const hasMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);

  const parts: string[] = [];
  if (hasCtrl) parts.push("Control");
  if (hasAlt) parts.push("Alt");
  if (hasShift) parts.push("Shift");
  if (hasMeta) parts.push(useMetaForMod ? "Command" : "Super");
  parts.push(key);
  return parts.join("+");
}

export function shortcutAcceleratorForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
  platform = defaultPlatform(),
): string | null {
  if (command === null) return null;
  const shortcut = effectiveShortcutsForCommand(keybindings, command, { platform })[0] ?? null;
  return shortcut ? keybindingShortcutToElectronAccelerator(shortcut, platform) : null;
}
