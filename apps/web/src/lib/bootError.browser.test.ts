import { expect, it, vi } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import { stubGlobal } from "../../test/render";
import { showBootError } from "./bootError";

function mountBootShell() {
  const bootShell = document.createElement("div");
  bootShell.id = "boot-shell";
  document.body.append(bootShell);
  return Object.assign(bootShell, { [Symbol.dispose]: () => bootShell.remove() });
}

it("offers Jones recovery help instead of an upstream download link on desktop", () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "linux",
    cliCommand: { getState: () => Promise.reject(new Error("unavailable")) },
    onUpdateState: () => () => undefined,
    getUpdateState: () => new Promise(() => undefined),
  });

  showBootError(new Error("boom"));

  expect(bootShell.textContent).toContain(
    "To reinstall or recover Jones Code, follow docs/user/updating.md",
  );
  expect(bootShell.textContent).not.toContain("Download and reinstall");
  const hrefs = [...bootShell.querySelectorAll("a")].map((link) => link.href);
  expect(hrefs.some((href) => href.includes("t3.codes"))).toBe(false);
  expect(hrefs).toEqual([
    expect.stringContaining(
      "https://github.com/Jones-Systems/Jones-Code/issues/new?template=bug_report.yml",
    ),
  ]);
  expect(bootShell.querySelector("#boot-error-command code")?.textContent).toBe("t3 triage");
});

it("keeps the recovery button concise and describes live transfer samples below it", () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  let publish: (state: DesktopUpdateState) => void = () => undefined;
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "linux",
    cliCommand: { getState: () => Promise.resolve(null) },
    onUpdateState: (listener: typeof publish) => {
      publish = listener;
      return () => undefined;
    },
    getUpdateState: () => new Promise(() => undefined),
  });
  const legacy: DesktopUpdateState = {
    enabled: true,
    status: "downloading",
    channel: "latest",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    currentVersion: "0.1.3",
    availableVersion: "0.1.4",
    downloadedVersion: null,
    downloadPercent: 53,
    releaseNotes: [],
    omittedReleaseCount: 0,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
  const jones = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "downloading",
    capability: { check: true, download: true, install: false, downloadProgress: 1 },
    downloadProgress: {
      receivedBytes: 142 * 1024 ** 2,
      totalBytes: 269 * 1024 ** 2,
      bytesPerSecond: 768 * 1024,
      stalled: false,
    },
  } as const satisfies NonNullable<DesktopUpdateState["jones"]>;

  showBootError(new Error("boom"));
  const button = bootShell.querySelector("#boot-error-update")!;
  const note = bootShell.querySelector<HTMLParagraphElement>("#boot-error-update-note")!;
  publish(legacy);
  expect(button.textContent).toBe("Downloading update (53%)");
  expect(note.hidden).toBe(true);
  publish({ ...legacy, jones });
  expect(note.textContent).toBe("142 MB of 269 MB, 768 KB/s");
  expect(note.hidden).toBe(false);
  publish({
    ...legacy,
    jones: { ...jones, downloadProgress: { ...jones.downloadProgress, stalled: true } },
  });
  expect(button.textContent).toBe("Downloading update (53%)");
  expect(note.textContent).toBe("142 MB of 269 MB · No data for 30+ seconds");
  expect(button.getAttribute("aria-describedby")).toBe(note.id);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  publish(legacy);
  expect(note.hidden).toBe(true);
  publish({ ...legacy, downloadPercent: null });
  expect(button.textContent).toBe("Downloading update");
  expect(note.hidden).toBe(true);
});

it("keeps the stalled download failure and retries the displayed build", async () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  const selection = { artifactId: 19, sourceSha: "a".repeat(40) };
  const failure = {
    status: "available",
    availableVersion: "0.1.4",
    canRetry: true,
    errorContext: "download",
    message: "Download failed (no data for 2 minutes). Try downloading the update again.",
    jones: {
      source: "jones-actions",
      channel: "jones-main",
      phase: "error",
      capability: { check: true, download: true, install: false },
      provenance: selection,
    },
  } as const;
  const downloadUpdate = vi.fn(async () => ({
    accepted: true,
    completed: false,
    state: {
      ...failure,
      status: "downloading",
      downloadPercent: null,
      message: null,
      errorContext: null,
      jones: { ...failure.jones, phase: "downloading" },
    },
  }));
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    cliCommand: { getState: () => Promise.resolve(null) },
    onUpdateState: () => () => undefined,
    getUpdateState: () => Promise.resolve(failure),
    downloadUpdate,
  });

  showBootError(new Error("boom"));
  const button = bootShell.querySelector<HTMLButtonElement>("#boot-error-update")!;
  const note = bootShell.querySelector<HTMLParagraphElement>("#boot-error-update-note")!;
  await vi.waitFor(() => expect(button.textContent).toBe("Retry download"));
  expect(note.textContent).toContain("Download failed (no data for 2 minutes).");
  expect(button.getAttribute("aria-describedby")).toBe(note.id);
  button.focus();
  button.click();
  expect(downloadUpdate).toHaveBeenCalledExactlyOnceWith(selection);
  await vi.waitFor(() => expect(button.textContent).toBe("Downloading update"));
  expect(document.activeElement).toBe(button);
  expect(note.hidden).toBe(true);
});
