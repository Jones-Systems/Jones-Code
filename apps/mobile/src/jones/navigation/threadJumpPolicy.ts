/**
 * Jones Code disables hardware-keyboard "Command+1..9 to go to thread" shortcuts
 * on mobile thread lists and sidebars (and removes them from the iPadOS Command-hold
 * HUD outside the Command Palette).
 */
export const MOBILE_THREAD_JUMP_ENABLED: boolean = false;

export const EMPTY_HARDWARE_KEYBOARD_COMMANDS: ReadonlyArray<never> = [];
