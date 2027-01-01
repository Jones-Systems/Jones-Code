# UI variations

Swap between named Jones Code frontend builds with one click instead of pasting folder paths or server URLs.

## Folder layout

Place each built web frontend in a subfolder of `~/.t3/ui-variations/` (or `<baseDir>/ui-variations/` when running with a custom `T3CODE_HOME`). Override the directory with `JONES_UI_VARIATIONS_DIR`.

Each variation folder must contain `index.html` at its root (or inside a `dist/` subfolder) and may include a `variation.json` metadata file:

```json
{
  "name": "Compact Model Picker & Separate Mic/Send",
  "description": "Fits High effort width and places the mic left of Superwhisper.",
  "createdAt": "2026-12-14T00:00:00.000Z",
  "updatedAt": "2026-12-14T02:00:00.000Z",
  "branch": "t3/fix-model-spacing-and-composer-controls",
  "commit": "48feb77170",
  "source": "PR #1709"
}
```

If `variation.json` is omitted, Jones Code derives a display name from the folder name.

## Ordering and unseen updates

- **Stable order by creation time.** Variations are ordered by `createdAt` (newest created first). Updating an existing variation preserves its `createdAt` so items do not jump around when republished.
- **Green update dot.** When an existing variation is updated (`updatedAt` advances past when you last viewed it), a small green dot appears vertically centered at the far right of that row in the sidebar popover and Settings. On desktop, an update leaves your current window alone. Choose **Reload** on that row or reselect it in the View menu when you’re ready.

On desktop, installing a different app commit returns you to **Default (Bundled)**. A build targeted at another app commit cannot be selected. Older variations still work without commit metadata. Desktop uses the installed commit when you first select or reopen one.

## Switch or remove variations

- **Settings → Jones Code → Appearance → UI variations** — Shows every discovered variation as a clickable button alongside **Default (Bundled)**, with **Refresh**, **Open folder**, and a per-variation **Remove** button. Search Settings for `variation` or `custom` to jump directly there.
- **Sidebar quick switcher** — Whenever at least one variation is present (or a custom frontend is active), a layers button appears in the sidebar utility bar for instant swapping and hover-to-remove cleanup from any view.
- **Desktop View menu** — **View → UI Variations** lists **Default (Bundled)** and every discovered variation as radio items, plus **Open Variations Folder…** and **Refresh Variations**.
- **Command Palette** — Run **UI Variations…** to jump straight to the switcher.
- **CLI cleanup** — Remove a variation folder from the terminal (for example after its PR merges) with `node scripts/jones/publish-ui-variation.ts --remove <slug>`. Removing the active variation in the app restores **Default (Bundled)** first. Removing its folder externally leaves the running desktop copy available until you switch or restart.

## Recover to the default UI

- **Desktop** — Choose **View → UI Variations → Default (Bundled)** or **View → Restore Bundled Frontend** from the app menu bar.
- **Browser** — Open `/?restore-bundled-ui=1` on the server origin to clear the active variation cookie and reload the bundled frontend.
