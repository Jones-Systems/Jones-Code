import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

/** Disables sidebar thread-jump shortcuts, jump hints, and Settings entries while keeping contract IDs valid. */
export const SIDEBAR_THREAD_JUMP_ENABLED: boolean = false;

export function isThreadJumpCommand(
  command: KeybindingCommand | string | null | undefined,
): boolean {
  return typeof command === "string" && command.startsWith("thread.jump.");
}

export function filterThreadJumpKeybindings(
  keybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  return SIDEBAR_THREAD_JUMP_ENABLED
    ? keybindings
    : keybindings.filter((binding) => !isThreadJumpCommand(binding.command));
}

export function filterThreadJumpCommands<T extends KeybindingCommand>(
  commands: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return SIDEBAR_THREAD_JUMP_ENABLED
    ? commands
    : commands.filter((command) => !isThreadJumpCommand(command));
}
