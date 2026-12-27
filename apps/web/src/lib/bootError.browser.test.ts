import { expect, it, vi } from "vite-plus/test";
import type { DesktopUpdateActionResult, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { JonesUpdateDownloadInput } from "@t3tools/contracts/jones/jonesUpdates";
import * as Schema from "effect/Schema";

import { stubGlobal } from "../../test/render";
import { showBootError } from "./bootError";

function mountBootShell() {
  const bootShell = document.createElement("div");
  bootShell.id = "boot-shell";
  document.body.append(bootShell);
  return Object.assign(bootShell, { [Symbol.dispose]: () => bootShell.remove() });
}

const legacyDownloading: DesktopUpdateState = {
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
  publish(legacyDownloading);
  expect(button.textContent).toBe("Downloading update (53%)");
  expect(note.hidden).toBe(true);
  publish({ ...legacyDownloading, jones });
  expect(note.textContent).toBe("142 MB of 269 MB, 768 KB/s");
  expect(note.hidden).toBe(false);
  publish({
    ...legacyDownloading,
    jones: { ...jones, downloadProgress: { ...jones.downloadProgress, stalled: true } },
  });
  expect(button.textContent).toBe("Downloading update (53%)");
  expect(note.textContent).toBe("142 MB of 269 MB · No data for 30+ seconds");
  expect(button.getAttribute("aria-describedby")).toBe(note.id);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  publish(legacyDownloading);
  expect(note.hidden).toBe(true);
  publish({ ...legacyDownloading, downloadPercent: null });
  expect(button.textContent).toBe("Downloading update");
  expect(note.hidden).toBe(true);
});

it.each(["Jones offer", "Jones retry", "Jones drift", "legacy retry"] as const)(
  "downloads and restarts the displayed build for a %s",
  async (mode) => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    using bootShell = mountBootShell();
    const legacy = mode === "legacy retry";
    const retry = mode !== "Jones offer";
    const drift = mode === "Jones drift";
    const selection = { artifactId: 13, sourceSha: "b".repeat(40) };
    const replacement = { artifactId: 99, sourceSha: "f".repeat(40) };
    const jones: NonNullable<DesktopUpdateState["jones"]> = {
      source: "jones-actions",
      channel: "jones-main",
      phase: retry ? "error" : "available",
      capability: { check: true, download: true, install: false },
      provenance: {
        ...selection,
        repository: "Jones-Systems/Jones-Code",
        sourceTree: "c".repeat(40),
        workflow: ".github/workflows/artifact-desktop-mac.yml",
        runId: 11,
        runAttempt: 1,
        artifactDigest: "d".repeat(64),
        platform: "darwin",
        architecture: "arm64",
        version: "0.1.4",
      },
    };
    const offered: DesktopUpdateState = {
      ...legacyDownloading,
      status: "available",
      downloadPercent: null,
      canRetry: retry,
      errorContext: retry ? "download" : null,
      message:
        retry && !legacy
          ? "Download failed (no data for 2 minutes). Try downloading the update again."
          : null,
      ...(legacy ? {} : { jones }),
    };
    const replacementJones = { ...jones, provenance: { ...jones.provenance!, ...replacement } };
    const replacementOffer: DesktopUpdateState = { ...offered, jones: replacementJones };
    const chosenJones = drift ? replacementJones : jones;
    const downloading: DesktopUpdateState = {
      ...legacyDownloading,
      downloadPercent: null,
      ...(legacy ? {} : { jones: { ...chosenJones, phase: "downloading" } }),
    };
    const stagedHandle = "e".repeat(64);
    const replacementHandle = "f".repeat(64);
    const staged: DesktopUpdateState = {
      ...downloading,
      status: "downloaded",
      downloadedVersion: offered.availableVersion,
      ...(legacy
        ? {}
        : {
            jones: {
              ...chosenJones,
              phase: "staged",
              stagedHandle,
              capability: { ...jones.capability, install: true },
            },
          }),
    };
    let publish: (state: DesktopUpdateState) => void = () => undefined;
    let currentSelection = legacy ? undefined : selection;
    let currentHandle = legacy ? undefined : stagedHandle;
    const finishDownload = Promise.withResolvers<void>();
    const finishRestart = Promise.withResolvers<void>();
    const downloadUpdate = vi.fn(
      async (request?: typeof selection): Promise<DesktopUpdateActionResult> => {
        if (
          request?.artifactId !== currentSelection?.artifactId ||
          request?.sourceSha !== currentSelection?.sourceSha
        ) {
          return { accepted: false, completed: false, state: replacementOffer };
        }
        await Promise.resolve();
        publish(downloading);
        await finishDownload.promise;
        publish(staged);
        return { accepted: true, completed: true, state: staged };
      },
    );
    const installUpdate = vi.fn(async (handle?: string): Promise<DesktopUpdateActionResult> => {
      if (handle !== currentHandle) {
        return {
          accepted: false,
          completed: false,
          state: { ...staged, jones: { ...staged.jones!, stagedHandle: currentHandle! } },
        };
      }
      await finishRestart.promise;
      const installing: DesktopUpdateState = legacy
        ? staged
        : { ...staged, jones: { ...staged.jones!, phase: "installing", stagedHandle: handle! } };
      publish(installing);
      return { accepted: true, completed: false, state: installing };
    });
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      cliCommand: { getState: () => Promise.resolve(null) },
      onUpdateState: (listener: typeof publish) => {
        publish = listener;
        return () => undefined;
      },
      getUpdateState: () => Promise.resolve(offered),
      downloadUpdate,
      installUpdate,
    });

    showBootError(new Error("boom"));
    const button = bootShell.querySelector<HTMLButtonElement>("#boot-error-update")!;
    const note = bootShell.querySelector<HTMLParagraphElement>("#boot-error-update-note")!;
    await vi.waitFor(() =>
      expect(button.textContent).toBe(retry ? "Retry download" : "Download update"),
    );
    if (retry) {
      expect(note.textContent).toContain(
        legacy ? "The update download failed." : "Download failed (no data for 2 minutes).",
      );
      expect(button.getAttribute("aria-describedby")).toBe(note.id);
    }
    button.focus();
    const changed = "The update changed. Review the current build and try again.";
    if (drift) {
      currentSelection = replacement;
      button.click();
      await vi.waitFor(() => expect(note.textContent).toContain(changed));
      expect((await downloadUpdate.mock.results[0]!.value)?.accepted).toBe(false);
    }
    button.click();
    button.click();
    const encode = Schema.encodeSync(JonesUpdateDownloadInput);
    await vi.waitFor(() => expect(button.textContent).toBe("Downloading update"));
    expect(document.activeElement).toBe(button);
    expect(note.hidden).toBe(true);
    finishDownload.resolve();
    await vi.waitFor(() => expect(button.textContent).toBe("Restart to update"));
    if (drift) {
      currentHandle = replacementHandle;
      button.click();
      await vi.waitFor(() => expect(note.textContent).toContain(changed));
      expect((await installUpdate.mock.results[0]!.value)?.accepted).toBe(false);
    }
    button.click();
    button.click();
    expect(installUpdate.mock.calls).toEqual(
      legacy ? [[]] : drift ? [[stagedHandle], [replacementHandle]] : [[stagedHandle]],
    );
    finishRestart.resolve();
    expect((await installUpdate.mock.results.at(-1)!.value)?.accepted).toBe(true);
    await vi.waitFor(() =>
      expect(button.textContent).toBe(legacy ? "Restart to update" : "Restarting to update"),
    );
    await vi.waitFor(() =>
      expect(bootShell.querySelector("[aria-live]")?.textContent).toBe(
        legacy ? "" : "Restarting to update",
      ),
    );
    expect(downloadUpdate.mock.calls).toEqual(
      legacy ? [[]] : drift ? [[encode(selection)], [encode(replacement)]] : [[encode(selection)]],
    );
  },
);

const pressStage: DesktopUpdateState = {
  ...legacyDownloading,
  status: "downloaded",
  downloadedVersion: "0.1.4",
  jones: {
    source: "jones-actions",
    channel: "jones-main",
    phase: "staged",
    stagedHandle: "a".repeat(64),
    capability: { check: true, download: true, install: true },
  },
};
const stageReplacement: DesktopUpdateState = {
  ...pressStage,
  downloadedVersion: "0.1.5",
  jones: { ...pressStage.jones!, stagedHandle: "b".repeat(64) },
};
const stageMissing: DesktopUpdateState = {
  ...pressStage,
  message: "The staged app is missing.",
  jones: {
    ...pressStage.jones!,
    phase: "blocked",
    capability: { check: true, download: true, install: false },
  },
};
const available: DesktopUpdateState = { ...legacyDownloading, status: "available" };

it.each(
  (
    [
      { change: "build", initial: pressStage, next: stageReplacement, keyboard: false },
      { change: "action", initial: available, next: pressStage, keyboard: true },
      { change: "stage availability", initial: pressStage, next: stageMissing, keyboard: false },
    ] as const
  ).flatMap((change) =>
    (["before", "during", "after"] as const).map((when) => ({ ...change, when })),
  ),
)("uses the build and action at press time when $change changes $when the press", async (test) => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  let publish: (state: DesktopUpdateState) => void = () => undefined;
  const reply = Promise.withResolvers<DesktopUpdateActionResult>();
  const request = vi.fn((..._args: unknown[]) => reply.promise);
  const downloadUpdate = vi.fn(() => request("download"));
  const installUpdate = vi.fn((handle: string) => request("install", handle));
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    cliCommand: { getState: () => Promise.resolve(null) },
    onUpdateState: (listener: typeof publish) => {
      publish = listener;
      return () => undefined;
    },
    getUpdateState: () => new Promise(() => undefined),
    downloadUpdate,
    installUpdate,
  });

  showBootError(new Error("boom"));
  const button = bootShell.querySelector<HTMLButtonElement>("#boot-error-update")!;
  const note = bootShell.querySelector("#boot-error-update-note")!;
  publish(test.initial);
  if (test.when === "before") publish(test.next);
  if (!button.hidden) {
    const pressEvent = (down: boolean) =>
      test.keyboard
        ? new KeyboardEvent(down ? "keydown" : "keyup", { key: " " })
        : new PointerEvent(down ? "pointerdown" : "pointerup", {
            button: 0,
            pointerId: 1,
            isPrimary: true,
          });
    button.dispatchEvent(pressEvent(true));
    if (test.when === "during") publish(test.next);
    button.dispatchEvent(pressEvent(false));
    // Deliberately deliver a click even if the push hid the button.
    button.dispatchEvent(new MouseEvent("click", { detail: test.keyboard ? 0 : 1 }));
  }
  if (test.when === "after") publish(test.next);

  const pressed = test.when === "before" ? test.next : test.initial;
  const expected =
    test.when === "during" || pressed === stageMissing
      ? []
      : pressed === available
        ? [["download"]]
        : [["install", pressed.jones!.stagedHandle]];
  expect(request.mock.calls).toEqual(expected);
  reply.resolve({ accepted: true, completed: false, state: pressed });
  await reply.promise;
  await Promise.resolve();
  expect(note.textContent).toContain(`Version ${test.next.downloadedVersion}`);
  if (test.change === "stage availability") {
    expect(button.hidden).toBe(true);
    expect(note.textContent).toContain("The staged app is missing.");
    expect(note.textContent).not.toContain("ready to install");
  } else {
    expect(button.textContent).toBe("Restart to update");
  }
  const changed = "The update changed. Review the current build and try again.";
  if (test.when === "during") expect(note.textContent).toContain(changed);
  else expect(note.textContent).not.toContain(changed);
});

it("explains when an older bridge cannot identify a Jones stage or accept its restart", async () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using _consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  const olderStage: DesktopUpdateState = {
    ...legacyDownloading,
    status: "downloaded",
    downloadedVersion: "0.1.4",
    jones: {
      source: "jones-actions",
      channel: "jones-main",
      phase: "staged",
      capability: { check: true, download: true, install: true },
    },
  };
  let publish: (state: DesktopUpdateState) => void = () => undefined;
  const installUpdate = vi.fn().mockRejectedValue(new Error("Unsupported install argument"));
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    cliCommand: { getState: () => Promise.resolve(null) },
    onUpdateState: (listener: typeof publish) => {
      publish = listener;
      return () => undefined;
    },
    getUpdateState: () => Promise.resolve(olderStage),
    installUpdate,
  });
  showBootError(new Error("boom"));
  const button = bootShell.querySelector<HTMLButtonElement>("#boot-error-update")!;
  const note = bootShell.querySelector<HTMLParagraphElement>("#boot-error-update-note")!;
  await vi.waitFor(() =>
    expect(note.textContent).toContain(
      "The downloaded build cannot be identified. Copy the error details for help.",
    ),
  );
  expect(button.hidden).toBe(true);
  expect(installUpdate).not.toHaveBeenCalled();

  const handle = "e".repeat(64);
  publish({ ...olderStage, jones: { ...olderStage.jones!, stagedHandle: handle } });
  expect(button.textContent).toBe("Restart to update");
  button.click();
  await vi.waitFor(() =>
    expect(note.textContent).toContain(
      "Restart did not start. Try again or copy the error details.",
    ),
  );
  expect(installUpdate.mock.calls).toEqual([[handle]]);
  expect(button.getAttribute("aria-disabled")).toBe("false");
});
