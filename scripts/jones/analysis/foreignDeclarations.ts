// Source identities reviewed for the finite foreign contracts selected in L8 Analysis270.
// These are change guards, not native API/hardware proof. Never regenerate during analysis.
export const sourcePins = {
  gjs: {
    "apps/desktop/gnome-extension/metadata.json":
      "34721bf5980dbce86ce8b3eafb77682403681d26dccd186ed60d11937920c796",
    "apps/desktop/gnome-extension/bundle.json":
      "7b4655ad26feed2f8295fbed19e68f1282dceb61359ca3e3320d35b99c795aef",
    "apps/desktop/gnome-extension/extension.js":
      "ac1847c576f738a07145cbc0d45d42a01714cd74f756f4df5bc15e584e395f37",
    "apps/desktop/gnome-extension/captureService.js":
      "8f3fd1e6f378a4d0da96b60fa734507bccc8364827279172e1af2eec72af8f8d",
    "apps/desktop/gnome-extension/captureFeedback.js":
      "c147a53955136721046a4581a8f1821f0ea5f40876c30bc58ae72f0f6e407d84",
    "apps/desktop/gnome-extension/feedbackGeometry.js":
      "32e9415cbd549216d051380af012423b696f1e297ae153e82d0187143d74e2a4",
    "apps/desktop/src/snapShot/gnomeCaptureBundle.ts":
      "dd4957590444b6d96dd436abca1236316a4524cfd30d300cfe180b39a1a43531",
    "apps/desktop/src/snapShot/GnomeCaptureSetup.ts":
      "6326cc5a064f263e1d11c30404bb510779307bc15421ea6b8795309a12f3fb1e",
    "apps/desktop/src/snapShot/DesktopSnapShot.ts":
      "f255cc9ff0b848e98a8940cca8a1fa36543313e1283c72bae93bd0c40bba357b",
    "scripts/build-desktop-artifact.ts":
      "328fb4228e5fb4f9705a6dc70644eacb417228a326c6e363f43e3e93610b4344",
  },
  pgrep: {
    "apps/desktop/scripts/electron-launcher.test.mjs":
      "4c3ca64525fb747b8c68578d74b689d6b6cce3be41f541fa658280ca8fbe8ecf",
  },
  hyprctl: {
    "apps/desktop/src/app/DesktopPreReadyPlatform.ts":
      "a71d8eb79376be178e41b6fd36c19caf88764e6b51a8c3a84ffd81c2ea03e49d",
    "apps/desktop/src/app/DesktopEarlyElectronStartup.ts":
      "b89a17714fd4dd24061f07dd395e8900a27366e0a6111a4c8c20700076343b9a",
  },
  compiler: {
    "tsconfig.base.json": "a05b5f588d037b5df8e12cdb32729fa7a9895ee788862a62cb2fa398d0c6fc82",
    "apps/web/tsconfig.json": "1e5e5fdefc5fc64d79f19075fb88e23df9695df8bcf4bd31fffd14250d56d5b1",
    "apps/web/vite.config.ts": "e0fd0ee15936c401cee6cb45130b24e9708157266bcac6521566f2e25440cf83",
    "scripts/jones/tsrs/typecheck.ts":
      "b9035485249e0e8c48a28554ea9f250de1efadf6e9b74a9c1e99a667d91bfd77",
    "scripts/jones/tsrs/local-mac-capacity.ts":
      "4e58be9f1ef2f3b155426a9800082fec235ceb01abbd540c82010389521bdf59",
    "scripts/jones/tsrs/capacity-lock.ts":
      "65bdf5a468d74bbbe5b3c4ed0e5ba1a28f5d472eae6fd05611a3bec74b64068a",
    "scripts/jones/worktree-setup/local-mac-admission.ts":
      "727a01eb62b326ae23e7cbb949abf5d50955801288efcb50849266180d626d2c",
    "scripts/jones/tsrs/identity.ts":
      "393e7232196c8566f08a7cbef1ccadd2c4f3b538fef10b3a628ebbac2b191570",
    "scripts/jones/tsrs/task-cache.ts":
      "f0924c7f2a11bd5da89cf645231e10d36d597618e8916bf6054723b9eb446625",
  },
} as const;

export const nativeImports = {
  "captureFeedback.js": [
    "Clutter=gi://Clutter",
    "Gio=gi://Gio",
    "GLib=gi://GLib",
    "Meta=gi://Meta",
    "St=gi://St",
    "*Main=resource:///org/gnome/shell/ui/main.js",
  ],
  "extension.js": [
    "Gio=gi://Gio",
    "GLib=gi://GLib",
    "Meta=gi://Meta",
    "Shell=gi://Shell",
    "St=gi://St",
    "{Extension}=resource:///org/gnome/shell/extensions/extension.js",
    "*Main=resource:///org/gnome/shell/ui/main.js",
  ],
} as const;
