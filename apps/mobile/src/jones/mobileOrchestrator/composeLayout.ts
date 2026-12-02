/** Windows shorter than this give the editor fewer lines so the dispatcher row stays in reach. */
const SHORT_WINDOW_HEIGHT = 700;

/**
 * How far the composer rises to rest on the keyboard. The rows under it stay where they are,
 * covered like a tab bar, so only the keyboard's height above them moves the composer.
 */
export function composerKeyboardLift(keyboardHeight: number, coveredHeight: number): number {
  "worklet";
  return Math.max(0, keyboardHeight - coveredHeight);
}

/**
 * The view picker's distance from the bottom edge. The workspace clearance follows the keyboard
 * for docks that ride above it; this picker stays put, so it keeps the clearance last seen with
 * the keyboard down.
 */
export function restingFooterClearance(input: {
  readonly clearance: number | undefined;
  readonly keyboardHeight: number;
  readonly resting: number | null;
}): number {
  if (input.clearance === undefined) return 16;
  if (input.keyboardHeight <= 0) return input.clearance;
  return input.resting ?? Math.max(16, input.clearance - input.keyboardHeight);
}

/** The editor scrolls its own text, so its height is fixed and typing never moves the controls. */
export function orchestratorEditorHeight(windowHeight: number, withAttachments: boolean): number {
  if (windowHeight >= SHORT_WINDOW_HEIGHT) return 160;
  // The attachment row would otherwise push the composer under the header above the keyboard.
  return withAttachments ? 80 : 112;
}

/** Attachments a staged request has taken stay in the draft until its outbox row exists. */
export function openOrchestratorAttachments<Attachment extends { readonly id: string }>(
  attachments: ReadonlyArray<Attachment>,
  stagedIds: ReadonlyArray<string> | undefined,
): ReadonlyArray<Attachment> {
  return stagedIds === undefined || stagedIds.length === 0
    ? attachments
    : attachments.filter((attachment) => !stagedIds.includes(attachment.id));
}
