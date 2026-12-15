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
  "branch": "t3/fix-model-spacing-and-composer-controls",
  "commit": "48feb77170",
  "source": "PR #1709"
}
```

If `variation.json` is omitted, Jones Code derives a display name from the folder name.

## Switch variations

- **Settings → Jones Code → Appearance → UI variations** — Shows every discovered variation as a clickable button alongside **Default (Bundled)**, with **Refresh** and **Open folder** actions. Search Settings for `variation` or `custom` to jump directly there.
- **Sidebar quick switcher** — Whenever at least one variation is present (or a custom frontend is active), a layers button appears in the sidebar utility bar for instant swapping from any view.
- **Desktop View menu** — **View → UI Variations** lists **Default (Bundled)** and every discovered variation as radio items, plus **Open Variations Folder…** and **Refresh Variations**.
- **Command Palette** — Run **UI Variations…** to jump straight to the switcher.

## Recover to the default UI

- **Desktop** — Choose **View → UI Variations → Default (Bundled)** or **View → Restore Bundled Frontend** from the app menu bar.
- **Browser** — Open `/?restore-bundled-ui=1` on the server origin to clear the active variation cookie and reload the bundled frontend.
