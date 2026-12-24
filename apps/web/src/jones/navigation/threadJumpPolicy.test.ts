import {
  STATIC_KEYBINDING_COMMANDS,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type KeybindingCommand,
} from "@t3tools/contracts/keybindings";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { isThreadNavigationShortcut, resolveShortcutCommand } from "../../keybindings";
import { searchSettings } from "../../components/settings/settingsSearch";
import {
  SIDEBAR_THREAD_JUMP_ENABLED,
  filterThreadJumpCommands,
  filterThreadJumpKeybindings,
  isThreadJumpCommand,
} from "./threadJumpPolicy";

describe("threadJumpPolicy", () => {
  it("disables sidebar thread jump shortcuts and hints in Jones Code", () => {
    expect(SIDEBAR_THREAD_JUMP_ENABLED).toBe(false);
  });

  it("rejects all numbered thread jumps during ordinary desktop shortcut resolution", () => {
    for (const key of "123456789") {
      expect(
        resolveShortcutCommand(
          { key, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "MacIntel", context: { isDesktop: true } },
        ),
      ).toBeNull();
    }
  });

  it("identifies only thread.jump.* commands", () => {
    for (const command of THREAD_JUMP_KEYBINDING_COMMANDS) {
      expect(isThreadJumpCommand(command)).toBe(true);
    }
    expect(isThreadJumpCommand("thread.next")).toBe(false);
    expect(isThreadJumpCommand("thread.previous")).toBe(false);
    expect(isThreadJumpCommand("modelPicker.jump.1")).toBe(false);
    expect(isThreadJumpCommand(null)).toBe(false);
    expect(isThreadJumpCommand(undefined)).toBe(false);
  });

  it("filters default and custom thread.jump.* bindings while preserving adjacent thread navigation and model picker jumps", () => {
    const custom = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS,
      { key: "mod+shift+9", command: "thread.jump.4" },
    ]);
    const filtered = filterThreadJumpKeybindings(custom);

    expect(filtered.some((binding) => binding.command.startsWith("thread.jump."))).toBe(false);
    expect(filtered.some((binding) => binding.command === "thread.next")).toBe(true);
    expect(filtered.some((binding) => binding.command === "thread.previous")).toBe(true);
    expect(filtered.some((binding) => binding.command === "modelPicker.jump.1")).toBe(true);
  });

  it("filters thread.jump.* out of static keybinding command options", () => {
    const commands = filterThreadJumpCommands(STATIC_KEYBINDING_COMMANDS);
    const hidden = new Set<KeybindingCommand>(THREAD_JUMP_KEYBINDING_COMMANDS);
    expect(commands.some((command) => hidden.has(command))).toBe(false);
    expect(commands).toContain("thread.next");
    expect(commands).toContain("thread.previous");
  });

  it("does not treat thread.jump.* as a thread navigation shortcut for terminal/composer yielding", () => {
    const jumpEvent = {
      key: "3",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    const nextEvent = {
      key: "]",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    };

    expect(
      isThreadNavigationShortcut(jumpEvent, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true },
      }),
    ).toBe(false);
    expect(
      isThreadNavigationShortcut(nextEvent, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true },
      }),
    ).toBe(true);
  });

  it("omits thread.jump.* entries from settings search", () => {
    for (const query of ["thread jump", "thread.jump.1", "Thread: Jump"]) {
      const results = searchSettings(query);
      expect(results.some((item) => item.id.startsWith("keybinding-thread.jump."))).toBe(false);
    }
  });
});
