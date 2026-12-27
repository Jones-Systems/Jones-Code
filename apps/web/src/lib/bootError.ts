import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { jonesDownloadProgressSourceText } from "@t3tools/shared/jones/downloadProgressText";

// Jones: `npx t3` would run upstream's npm package; the Jones CLI keeps the `t3` command name.
const FALLBACK_TRIAGE_COMMAND = "t3 triage";
// Jones: replaces upstream's download link. Jones Code has no public download page, and an
// upstream build shares this app's bundle ID and would replace it. Inline: this file loads alone.
const JONES_BOOT_RECOVERY_HELP =
  "To reinstall or recover Jones Code, follow docs/user/updating.md and docs/user/install.md. Jones Code has no public download page. Do not install an upstream T3 Code build: it shares this app's bundle ID and would replace Jones Code.";
// Jones: this repository has the same bug_report.yml form, so the prefilled fields still apply.
const ISSUE_URL = "https://github.com/Jones-Systems/Jones-Code/issues/new";
const LAST_FAILURE_KEY = "t3code:boot-failed-at";
const REPEAT_FAILURE_MS = 5 * 60_000;
const MAX_CAUSES = 3;
const MAX_ERROR_CHARS = 6_000;
const COPY_BLOCKED = "Copy was blocked. The text is selected so you can copy it manually.";
const UPDATE_DOWNLOAD_FAILED = "The update download failed. Try downloading it again.";
const UPDATE_INSTALL_FAILED = "The update install failed. Try Restart to update again.";
const UPDATE_CHANGED = "The update changed. Review the current build and try again.";
const UPDATE_STAGE_UNKNOWN =
  "The downloaded build cannot be identified. Copy the error details for help.";
const UPDATE_STAGE_UNAVAILABLE = "This update cannot be installed right now.";

/** The Windows launcher is a `.cmd` run from PowerShell, which needs `&` to run a quoted path. */
function launcherCommand(launcherPath: string) {
  if (launcherPath.endsWith(".cmd")) {
    return /^[\w:\\.-]+$/.test(launcherPath)
      ? launcherPath
      : `& '${launcherPath.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
  }
  return /^[\w@%+=:,./-]+$/.test(launcherPath)
    ? launcherPath
    : `'${launcherPath.replaceAll("'", `'"'"'`)}'`;
}

/** Desktop can run its bundled launcher without Node; everything else names the CLI. */
export async function resolveTriageCommand(bridge: DesktopBridge | undefined) {
  try {
    const state = await bridge?.cliCommand.getState();
    // Windows reports onPath from its PATH entry alone; only an existing launcher proves it runs.
    if (state?.launcherPath) {
      // In WSL-only mode onPath describes the distro, not the host shell this command is pasted into.
      return state.onPath && state.wslDistro === undefined
        ? "t3 triage"
        : `${launcherCommand(state.launcherPath)} triage`;
    }
  } catch (error) {
    console.warn("Could not read the desktop CLI state.", error);
  }
  return FALLBACK_TRIAGE_COMMAND;
}

/** The update button only appears when the desktop updater has a newer build to offer. */
function updateActionFor(state: DesktopUpdateState | null | undefined) {
  if (state?.jones?.phase === "blocked")
    return {
      kind: "unavailable",
      version: state.downloadedVersion ?? state.availableVersion,
      reason: state.jones.message ?? state.message ?? UPDATE_STAGE_UNAVAILABLE,
    } as const;
  switch (state?.status) {
    case "available": {
      const version = state.availableVersion;
      if (state.jones === undefined)
        return { kind: "download", version, selection: undefined } as const;
      const provenance = state.jones.provenance;
      if (!state.jones.capability.download || provenance === undefined) return null;
      return {
        kind: "download",
        version,
        selection: { artifactId: provenance.artifactId, sourceSha: provenance.sourceSha },
      } as const;
    }
    case "downloading": {
      const transfer = jonesDownloadProgressSourceText(state.jones);
      const percent = state.downloadPercent === null ? null : Math.round(state.downloadPercent);
      return { kind: "downloading", percent, transfer } as const;
    }
    case "downloaded": {
      const version = state.downloadedVersion;
      if (state.jones === undefined)
        return { kind: "install", version, stagedHandle: undefined } as const;
      if (state.jones.phase === "preparing" || state.jones.phase === "installing")
        return { kind: "restarting" } as const;
      const stagedHandle = state.jones.stagedHandle;
      if (!state.jones.capability.install || stagedHandle === undefined)
        return {
          kind: "unavailable",
          version,
          reason:
            state.jones.message ??
            state.message ??
            (stagedHandle === undefined ? UPDATE_STAGE_UNKNOWN : UPDATE_STAGE_UNAVAILABLE),
        } as const;
      return { kind: "install", version, stagedHandle } as const;
    }
    default:
      return null;
  }
}

type UpdateAction = ReturnType<typeof updateActionFor>;
type UpdateRequest = Extract<UpdateAction, { kind: "download" | "install" }>;

function sameUpdateRequest(request: UpdateRequest, current: UpdateAction) {
  if (current?.kind !== "download" && current?.kind !== "install") return false;
  if (request.version !== current.version) return false;
  if (request.kind === "install")
    return current?.kind === "install" && request.stagedHandle === current.stagedHandle;
  return (
    current?.kind === "download" &&
    request.selection?.artifactId === current.selection?.artifactId &&
    request.selection?.sourceSha === current.selection?.sourceSha
  );
}

function safeString(value: unknown) {
  try {
    return String(value);
  } catch {
    return "";
  }
}

function describeOne(value: unknown) {
  if (value instanceof Error) {
    const header = value.message ? `${value.name}: ${value.message}` : value.name;
    // V8 stacks start with the header; Safari and Firefox stacks do not.
    const stack = typeof value.stack === "string" ? value.stack : "";
    return stack === header || stack.startsWith(`${header}\n`)
      ? stack
      : [header, stack].filter(Boolean).join("\n");
  }
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? safeString(value);
  } catch {
    return safeString(value);
  }
}

/** Hosts can name private machines, and pairing tokens live in query strings and hashes. */
function redact(text: string) {
  return text
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s/?#'"()]+/gi, "")
    .replace(/[?#][^\s'"()]*=[^\s'"()]*?((?::\d+){1,2})?(?=[\s'"()]|$)/g, "$1");
}

export interface BootErrorEnvironment {
  readonly version: string;
  readonly channel: string;
  readonly surface: "desktop" | "web";
  readonly platform: string;
  readonly userAgent: string;
  readonly time: string;
}

/** Plain text that is shown and copied as-is, so users see exactly what they share. */
export function buildErrorReport(error: unknown, environment: BootErrorEnvironment) {
  const parts: Array<string> = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current != null && !seen.has(current) && parts.length <= MAX_CAUSES) {
    seen.add(current);
    const text = describeOne(current);
    parts.push(parts.length === 0 ? text : `Caused by: ${text}`);
    current = current instanceof Error ? current.cause : undefined;
  }
  let details = redact(parts.join("\n") || "(no error message)");
  if (details.length > MAX_ERROR_CHARS) {
    let end = MAX_ERROR_CHARS;
    const last = details.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    details = `${details.slice(0, end)}\n[truncated]`;
  }
  return [
    details,
    "",
    `Version: ${environment.version}`,
    `Channel: ${environment.channel}`,
    `Surface: ${environment.surface}`,
    `Platform: ${environment.platform}`,
    `User agent: ${environment.userAgent}`,
    `Time: ${environment.time}`,
  ].join("\n");
}

function clientPlatform(bridge: DesktopBridge | undefined) {
  try {
    return bridge?.getClientPlatform() ?? navigator.platform;
  } catch {
    return navigator.platform;
  }
}

function readEnvironment(bridge: DesktopBridge | undefined): BootErrorEnvironment {
  const version = import.meta.env.APP_VERSION;
  return {
    version,
    channel:
      import.meta.env.VITE_RELEASE_CHANNEL || /-(nightly|preview)\./.exec(version)?.[1] || "stable",
    surface: bridge ? "desktop" : "web",
    platform: clientPlatform(bridge),
    userAgent: navigator.userAgent,
    time: new Date().toISOString(),
  };
}

/** Opens More options by default when startup already failed in this tab a moment ago. */
function isRepeatFailure(now: number) {
  try {
    const previous = Number(sessionStorage.getItem(LAST_FAILURE_KEY));
    sessionStorage.setItem(LAST_FAILURE_KEY, String(now));
    return now - previous < REPEAT_FAILURE_MS;
  } catch {
    return false;
  }
}

const icon = (paths: string) =>
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const COPY_ICON = icon(
  '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
);
const CHECK_ICON = icon('<path d="M20 6 9 17l-5-5"/>');

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: ReadonlyArray<Node | string> = [],
) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function selectContents(target: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function copySelection() {
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

/** Plain http has no Clipboard API, but the legacy copy command still works on a selection. */
function copyText(target: HTMLElement, onCopied: () => void, onBlocked: (hint: string) => void) {
  const fallback = () => {
    selectContents(target);
    if (copySelection()) return onCopied();
    onBlocked(
      /Mac|iPhone|iPad/.test(navigator.platform) ? "Press ⌘C to copy" : "Press Ctrl+C to copy",
    );
  };
  const clipboard = window.isSecureContext ? navigator.clipboard : undefined;
  if (typeof clipboard?.writeText !== "function") return fallback();
  clipboard.writeText(target.textContent ?? "").then(onCopied, fallback);
}

function mountUpdateButton(
  bridge: DesktopBridge,
  button: HTMLButtonElement,
  note: HTMLParagraphElement,
  announce: (text: string) => void,
) {
  let state: DesktopUpdateState | undefined;
  let action: UpdateAction = null;
  let pending = false;
  let feedback = "";
  let announced = "";
  let pushes = 0;
  type Press = { readonly request: UpdateRequest | undefined; changed: boolean };
  const presses = new Map<"pointer" | "key", Press>();
  const render = () => {
    action = updateActionFor(state);
    for (const press of presses.values()) {
      const different = press.request
        ? !sameUpdateRequest(press.request, action)
        : action?.kind === "download" || action?.kind === "install";
      if (!press.changed && different) {
        press.changed = true;
        feedback = UPDATE_CHANGED;
      }
    }
    button.hidden = action === null || action.kind === "unavailable";
    // aria-disabled keeps keyboard focus on the button while the download runs.
    button.setAttribute(
      "aria-disabled",
      String(pending || action?.kind === "downloading" || action?.kind === "restarting"),
    );
    const retryDownload = action?.kind === "download" && state?.errorContext === "download";
    if (action?.kind === "download")
      button.textContent = retryDownload ? "Retry download" : "Download update";
    if (action?.kind === "downloading")
      button.textContent =
        action.percent === null ? "Downloading update" : `Downloading update (${action.percent}%)`;
    if (action?.kind === "install") button.textContent = "Restart to update";
    if (action?.kind === "restarting") button.textContent = "Restarting to update";
    const failure = retryDownload
      ? ((state?.jones?.phase === "error" ? state.message : null) ?? UPDATE_DOWNLOAD_FAILED)
      : action?.kind === "install" && state?.errorContext === "install"
        ? UPDATE_INSTALL_FAILED
        : "";
    const unavailable = action?.kind === "unavailable" ? action.reason : "";
    const version =
      action && "version" in action && action.version !== null
        ? action.kind === "unavailable"
          ? `Version ${action.version}.`
          : `Version ${action.version} is ${action.kind === "install" ? "ready to install" : "available"}.`
        : "";
    const transfer = action?.kind === "downloading" ? action.transfer : undefined;
    const status = [feedback || failure, unavailable].filter(Boolean).join(" ");
    const detail = [version, transfer, status].filter(Boolean).join(" ");
    const announcement =
      action?.kind === "restarting" && !feedback ? "Restarting to update" : status;
    if (announced !== announcement) {
      announced = announcement;
      announce(announcement);
    }
    if (detail === note.textContent) return;
    note.textContent = detail;
    note.hidden = !detail;
    if (detail) button.setAttribute("aria-describedby", note.id);
    else button.removeAttribute("aria-describedby");
  };
  const beginPress = (source: "pointer" | "key") => {
    const request =
      !pending && (action?.kind === "download" || action?.kind === "install") ? action : undefined;
    presses.set(source, { request, changed: false });
  };
  const endPress = (source: "pointer" | "key") => {
    const press = presses.get(source);
    if (press === undefined) return;
    // The browser activates the button after pointerup or Space keyup.
    setTimeout(() => {
      if (presses.get(source) === press) presses.delete(source);
    }, 0);
  };
  button.addEventListener("pointerdown", (event) => {
    if (event.isPrimary && event.button === 0) beginPress("pointer");
  });
  button.addEventListener("pointerup", (event) => {
    if (event.isPrimary && event.button === 0) endPress("pointer");
  });
  button.addEventListener("pointercancel", (event) => {
    if (event.isPrimary) presses.delete("pointer");
  });
  const isActivationKey = (key: string) => key === "Enter" || key === " ";
  button.addEventListener("keydown", (event) => {
    if (!isActivationKey(event.key) || event.isComposing) return;
    if (event.repeat) event.preventDefault();
    else beginPress("key");
  });
  button.addEventListener("keyup", (event) => {
    if (isActivationKey(event.key)) endPress("key");
  });
  button.addEventListener("click", async (event) => {
    const source = event.detail === 0 ? "key" : "pointer";
    const press = presses.get(source);
    presses.delete(source);
    if (press?.changed || (press?.request && !sameUpdateRequest(press.request, action))) {
      feedback = UPDATE_CHANGED;
      render();
      return;
    }
    const request = press ? press.request : action;
    if (
      pending ||
      event.detail > 1 ||
      (request?.kind !== "download" && request?.kind !== "install")
    )
      return;
    const before = pushes;
    const refused =
      request.kind === "download"
        ? "Download did not start. Try again or copy the error details."
        : "Restart did not start. Try again or copy the error details.";
    pending = true;
    feedback = "";
    render();
    try {
      const result = await (request.kind === "install"
        ? request.stagedHandle === undefined
          ? bridge.installUpdate()
          : bridge.installUpdate(request.stagedHandle)
        : request.selection === undefined
          ? bridge.downloadUpdate()
          : bridge.downloadUpdate(request.selection));
      // A status push may describe a newer offer or stage than the command reply.
      if (pushes === before) state = result.state;
      if (!result.accepted)
        feedback = sameUpdateRequest(request, updateActionFor(state)) ? refused : UPDATE_CHANGED;
    } catch (error) {
      feedback = refused;
      console.warn("Could not update T3 Code.", error);
    } finally {
      pending = false;
      render();
    }
  });
  // A pushed state is newer than the initial read, so the read must not overwrite it.
  try {
    bridge.onUpdateState((next) => {
      pushes++;
      state = next;
      render();
    });
    bridge.getUpdateState().then(
      (initial) => {
        if (pushes !== 0) return;
        state = initial;
        render();
      },
      (error: unknown) => console.warn("Could not read the desktop update state.", error),
    );
  } catch (error) {
    console.warn("Could not read the desktop update state.", error);
  }
}

export function showBootError(error: unknown) {
  console.error("T3 Code failed to start.", error);
  const bootShell = document.getElementById("boot-shell");
  if (!bootShell) return;

  const bridge = window.desktopBridge;
  const environment = readEnvironment(bridge);
  const offline = !bridge && navigator.onLine === false;

  const status = element("span", { className: "boot-error-sr" });
  status.setAttribute("aria-live", "polite");
  // Clearing first makes screen readers announce a repeated message.
  let announcement: ReturnType<typeof setTimeout> | undefined;
  const announce = (text: string) => {
    clearTimeout(announcement);
    status.textContent = "";
    announcement = text ? setTimeout(() => (status.textContent = text), 100) : undefined;
  };

  const message = element("div", {}, [
    element("h1", { textContent: "T3 Code failed to start" }),
    element("p", {
      textContent: offline
        ? "This browser appears to be offline. Check the connection, then reload."
        : "We are not sure why. Try a reload first.",
    }),
  ]);
  message.setAttribute("role", "alert");

  const reload = element("button", {
    id: "boot-error-reload",
    type: "button",
    textContent: "Reload",
  });
  reload.addEventListener("click", () => window.location.reload());
  const update = element("button", { id: "boot-error-update", type: "button", hidden: true });
  const updateNote = element("p", { id: "boot-error-update-note", hidden: true });
  if (bridge) mountUpdateButton(bridge, update, updateNote, announce);

  const command = element("code", { textContent: FALLBACK_TRIAGE_COMMAND });
  const copyCommand = element("button", {
    className: "boot-error-icon",
    type: "button",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- boot failure page renders before the i18n runtime loads
    title: "Copy command",
    innerHTML: COPY_ICON,
  });
  // oxlint-disable-next-line t3code/no-untranslated-copy -- boot failure page renders before the i18n runtime loads
  copyCommand.setAttribute("aria-label", "Copy command");
  copyCommand.addEventListener("click", () =>
    copyText(
      command,
      () => {
        copyCommand.innerHTML = CHECK_ICON;
        copyCommand.title = "Copied";
        // oxlint-disable-next-line t3code/no-untranslated-copy -- boot failure page renders before the i18n runtime loads
        copyCommand.setAttribute("aria-label", "Copied");
        // oxlint-disable-next-line t3code/no-untranslated-copy -- boot failure page renders before the i18n runtime loads
        announce("Copied to clipboard.");
      },
      (hint) => {
        copyCommand.textContent = hint;
        copyCommand.title = hint;
        copyCommand.setAttribute("aria-label", hint);
        announce(COPY_BLOCKED);
      },
    ),
  );
  void resolveTriageCommand(bridge).then((value) => (command.textContent = value));

  let report = "(no error message)";
  try {
    report = buildErrorReport(error, environment);
  } catch (reportError) {
    console.warn("Could not describe the startup error.", reportError);
  }
  const details = element("pre", { id: "boot-error-details", tabIndex: 0, textContent: report });
  const copyDetails = element("button", { type: "button", textContent: "Copy error details" });
  copyDetails.addEventListener("click", () =>
    copyText(
      details,
      () => {
        copyDetails.textContent = "Copied";
        // oxlint-disable-next-line t3code/no-untranslated-copy -- boot failure page renders before the i18n runtime loads
        announce("Copied to clipboard.");
      },
      (hint) => {
        copyDetails.textContent = hint;
        announce(COPY_BLOCKED);
      },
    ),
  );

  const issue = new URL(ISSUE_URL);
  issue.searchParams.set("template", "bug_report.yml");
  issue.searchParams.set("title", "T3 Code failed to start");
  issue.searchParams.set("area", "apps/web");
  issue.searchParams.set("version", `${environment.version} (${environment.channel})`);
  issue.searchParams.set("environment", `${environment.surface}, ${environment.platform}`);
  const link = (href: string, textContent: string) =>
    element("a", { href, textContent, target: "_blank", rel: "noreferrer" });

  const more = element("details", { open: isRepeatFailure(Date.now()) }, [
    element("summary", { textContent: "More options if it keeps failing" }),
    // Jones: recovery help instead of upstream's download link.
    ...(bridge ? [element("p", { textContent: JONES_BOOT_RECOVERY_HELP })] : []),
    element("div", {}, [
      element("p", {
        textContent:
          "Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report.",
      }),
      element("div", { id: "boot-error-command" }, [command, copyCommand]),
    ]),
    element("div", {}, [
      details,
      element("p", {
        textContent: "Details may include local file paths and names. Check before sharing.",
      }),
      element("div", { id: "boot-error-report" }, [
        copyDetails,
        link(issue.href, "File a bug report on GitHub"),
      ]),
    ]),
  ]);

  bootShell.replaceChildren(
    element("div", { id: "boot-error" }, [
      message,
      element("div", { id: "boot-error-actions" }, [reload, update]),
      updateNote,
      more,
      status,
    ]),
  );
}
