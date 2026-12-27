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
      "613cf3e834933330af03a585792df6d96cc4828f0c29bcfb306b58f335fdb2de",
    "apps/desktop/src/snapShot/DesktopSnapShot.ts":
      "d84a0f0bacc8d4aa734c8d907d92fd0394fdf1e0870867d0b3d92385e229ac7b",
    "scripts/build-desktop-artifact.ts":
      "043f56097423187e072524641bf4960ff281bbcaac83d6dd29eab1ca6964c2bf",
  },
  pgrep: {
    "apps/desktop/scripts/electron-launcher.test.mjs":
      "433980549f10b21f70854a6cc8993528a38193192b3ac32dcb054406ed972ad7",
  },
  hyprctl: {
    "apps/desktop/src/app/DesktopPreReadyPlatform.ts":
      "86ae679ffaed33da4390131d94fab3ae7c042e1a1fef1f6a2213ee2ed7a0225c",
    "apps/desktop/src/app/DesktopEarlyElectronStartup.ts":
      "c25ac9f38ddb03d1c0c489f8b79b94b7d90afba69853ac0652a5d538b4c13b60",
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
