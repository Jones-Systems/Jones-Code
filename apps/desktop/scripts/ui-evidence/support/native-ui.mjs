// Ordinary UI gestures shared by native scenarios. The harness stages this directory at
// /harness/support beside /harness/scenario.mjs.

// The sidebar shift guard (apps/web/src/components/Sidebar.shiftGuard.ts) drops presses on a row
// that something other than the user moved within the last 500 ms. Seeding threads while the
// sidebar is mounted inserts later rows above earlier ones, so a click right after an earlier
// row first paints can be swallowed.
export const MOVED_ROW_QUIET_MS = 600;

/** Resolves once the row's top has held still for `quietMs`, so a press reaches the row. */
export async function waitForRowToSettle(
  locator,
  {
    quietMs = MOVED_ROW_QUIET_MS,
    timeoutMs = 15000,
    intervalMs = 50,
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const deadline = now() + timeoutMs;
  let top = null;
  let stableSince = now();
  for (;;) {
    const box = await locator.boundingBox();
    const at = now();
    const nextTop = box === null ? null : box.y;
    if (nextTop === null || nextTop !== top) {
      top = nextTop;
      stableSince = at;
    } else if (at - stableSince >= quietMs) {
      return box;
    }
    if (at >= deadline) {
      throw new Error(`Sidebar row did not hold its position for ${quietMs} ms`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Reads the server until `saved` accepts its snapshot, because the window shows a pin or a rename
 * before the server has stored it. Past `timeoutMs` it returns the last snapshot, so the caller's
 * own assertion names what is missing. `waitedMs` keeps a slow save visible in the evidence.
 */
export async function readSavedSnapshot(
  read,
  saved,
  {
    timeoutMs = 5000,
    intervalMs = 50,
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const startedAt = now();
  for (;;) {
    const snapshot = await read();
    const waitedMs = Math.round(now() - startedAt);
    if (saved(snapshot) || waitedMs >= timeoutMs) return { snapshot, waitedMs };
    await sleep(intervalMs);
  }
}

/** Selects the follow-up behavior in Settings / Chat and asserts the rendered choice. */
export async function configureFollowUpBehavior(ctx, behavior) {
  await ctx.page.getByRole("button", { name: "Settings", exact: true }).click();
  const settingsDialog = ctx.page.getByRole("dialog", { name: "Settings", exact: true });
  await settingsDialog.waitFor({ state: "visible" });
  await settingsDialog
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Chat", exact: true })
    .click();
  const followUp = settingsDialog.getByRole("combobox", {
    name: "Follow-up behavior",
    exact: true,
  });
  await followUp.click();
  await ctx.page.getByRole("option", { name: behavior, exact: true }).click();
  ctx.assert(
    (await followUp.textContent()).trim() === behavior,
    `Disposable UI follow-up preference is ${behavior}`,
  );
  return settingsDialog;
}

export async function closeSettingsModal(settingsDialog) {
  await settingsDialog.getByRole("button", { name: "Close", exact: true }).click();
  await settingsDialog.waitFor({ state: "hidden" });
}
