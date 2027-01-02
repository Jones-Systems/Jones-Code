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
      "d21cdff0c118bf5db5180c7ba995a2b8ed0b2f64857c762d5a3f88bed04bd2db",
    "apps/desktop/src/snapShot/DesktopSnapShot.ts":
      "3e4940eb8652477940d8e129a79fac9b561169083d559d6098f5d46ad2e29b5f",
    "scripts/build-desktop-artifact.ts":
      "1ad592d731779266b6bcf0d84247a909ead09c90559f15cf7b79b68fe3b7f2ad",
  },
  pgrep: {
    "apps/desktop/scripts/electron-launcher.test.mjs":
      "433980549f10b21f70854a6cc8993528a38193192b3ac32dcb054406ed972ad7",
  },
  hyprctl: {
    "apps/desktop/src/app/DesktopPreReadyPlatform.ts":
      "f390de2aa6bb490de6d6eb43cc2692d7b8ac3d008e32179ed65ca43c1cd152c4",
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
