import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  keybindingShortcutToElectronAccelerator,
  shortcutAcceleratorForCommand,
} from "./contextMenuShortcuts";

describe("keybindingShortcutToElectronAccelerator", () => {
  it("maps platform-dependent mod shortcuts to Electron accelerators", () => {
    const shortcut = {
      key: "p",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    };

    expect(keybindingShortcutToElectronAccelerator(shortcut, "MacIntel")).toBe("Shift+Command+P");
    expect(keybindingShortcutToElectronAccelerator(shortcut, "Win32")).toBe("Control+Shift+P");
    expect(keybindingShortcutToElectronAccelerator(shortcut, "Linux x86_64")).toBe(
      "Control+Shift+P",
    );
  });

  it("maps named, function, and supported punctuation keys", () => {
    const base = {
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: true,
      modKey: false,
    };

    expect(keybindingShortcutToElectronAccelerator({ ...base, key: " " }, "MacIntel")).toBe(
      "Alt+Space",
    );
    expect(keybindingShortcutToElectronAccelerator({ ...base, key: "+" }, "MacIntel")).toBe(
      "Alt+Plus",
    );
    expect(keybindingShortcutToElectronAccelerator({ ...base, key: "arrowup" }, "MacIntel")).toBe(
      "Alt+Up",
    );
    expect(keybindingShortcutToElectronAccelerator({ ...base, key: "enter" }, "MacIntel")).toBe(
      "Alt+Return",
    );
    expect(keybindingShortcutToElectronAccelerator({ ...base, key: "f12" }, "MacIntel")).toBe(
      "Alt+F12",
    );
    expect(keybindingShortcutToElectronAccelerator({ ...base, key: "[" }, "MacIntel")).toBe(
      "Alt+[",
    );
  });

  it("returns null for keys without an Electron accelerator token", () => {
    expect(
      keybindingShortcutToElectronAccelerator(
        {
          key: "'",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
        "MacIntel",
      ),
    ).toBeNull();
    expect(
      keybindingShortcutToElectronAccelerator(
        {
          key: "AudioVolumeUp",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: false,
        },
        "MacIntel",
      ),
    ).toBeNull();
  });
});

describe("shortcutAcceleratorForCommand", () => {
  it("resolves effective command bindings into Electron accelerators", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+shift+p", command: "thread.pin" },
      { key: "mod+shift+s", command: "thread.settle" },
    ]);

    expect(shortcutAcceleratorForCommand(keybindings, "thread.pin", "MacIntel")).toBe(
      "Shift+Command+P",
    );
    expect(shortcutAcceleratorForCommand(keybindings, "thread.settle", "Win32")).toBe(
      "Control+Shift+S",
    );
    expect(shortcutAcceleratorForCommand(keybindings, "thread.regenerateTitle", "MacIntel")).toBe(
      null,
    );
    expect(shortcutAcceleratorForCommand(keybindings, null, "MacIntel")).toBeNull();
  });
});
