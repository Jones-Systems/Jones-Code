import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { jonesDownloadProgressSourceText } from "@t3tools/shared/jones/downloadProgressText";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as JonesRemedies from "../jones/remedies.ts";
import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import recoveryTemplate from "./startupRecovery.html?raw";

// Buttons are plain links to this host; will-navigate cancels them and runs the action.
const ACTION_ORIGIN = "https://startup-recovery.invalid";
const RECOVERY_DESCRIPTION_WORLD_ID = 1007;

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-startup-recovery",
);

type DownloadSelection = Parameters<
  NonNullable<DesktopUpdates.DesktopUpdates["Service"]["downloadSelected"]>
>[0];

type RecoveryUpdateTarget =
  | { readonly kind: "legacy"; readonly prepared: boolean }
  | { readonly kind: "download"; readonly selection: DownloadSelection }
  | { readonly kind: "install"; readonly stagedHandle: string };

interface RecoveryUpdateOffer {
  readonly _tag: "Update";
  readonly version: string;
  readonly target: RecoveryUpdateTarget;
  readonly retryMessage?: string;
}

export type StartupRecoveryOffer =
  | { readonly _tag: "Checking" }
  | RecoveryUpdateOffer
  | {
      readonly _tag: "Downloading";
      readonly version: string;
      readonly percent: number | null;
      readonly transfer?: string;
    }
  | { readonly _tag: "Restarting" }
  | { readonly _tag: "Unavailable"; readonly version: string | null; readonly reason: string }
  | { readonly _tag: "Releases" }
  | { readonly _tag: "ManagedPolicy" };

const STARTUP_RECOVERY_ACTIONS = ["releases", "copy", "quit"] as const;
type StartupRecoveryAction = (typeof STARTUP_RECOVERY_ACTIONS)[number];
const UPDATE_CHANGED = msg("The update changed. Review the current build and try again.");

// Even a build that failed before readiness may have migrated the database past the last good version.
function isRecoveryUpdate(update: DesktopUpdateState, version: string) {
  return (
    version !== update.notAppliedVersion &&
    compareSemverVersions(version, update.currentVersion) > 0
  );
}

export function resolveStartupRecoveryOffer(
  update: DesktopUpdateState,
  kind: BackendStartupFailure["kind"],
): StartupRecoveryOffer {
  if (
    update.status === "downloading" &&
    update.availableVersion !== null &&
    isRecoveryUpdate(update, update.availableVersion)
  ) {
    const transfer = jonesDownloadProgressSourceText(update.jones);
    return {
      _tag: "Downloading",
      version: update.availableVersion,
      percent: update.downloadPercent,
      ...(transfer === undefined ? {} : { transfer }),
    };
  }
  const updateVersion =
    update.downloadedVersion ?? (update.status === "available" ? update.availableVersion : null);
  const { jones } = update;
  if (
    jones !== undefined &&
    (jones.phase === "blocked" ||
      (update.status === "downloaded" &&
        jones.phase !== "preparing" &&
        jones.phase !== "installing" &&
        (!jones.capability.install || jones.stagedHandle === undefined)))
  ) {
    return {
      _tag: "Unavailable",
      version: updateVersion ?? update.availableVersion,
      reason:
        jones.message ?? update.message ?? m(msg("This update cannot be installed right now.")),
    };
  }
  if (updateVersion !== null && isRecoveryUpdate(update, updateVersion)) {
    if (jones?.phase === "preparing" || jones?.phase === "installing")
      return { _tag: "Restarting" };
    let target: RecoveryUpdateTarget | undefined;
    if (jones === undefined) {
      target = { kind: "legacy", prepared: update.downloadedVersion !== null };
    } else if (update.downloadedVersion !== null) {
      if (jones.stagedHandle !== undefined)
        target = { kind: "install", stagedHandle: jones.stagedHandle };
    } else if (jones.capability.download && jones.provenance !== undefined) {
      const { artifactId, sourceSha } = jones.provenance;
      target = { kind: "download", selection: { artifactId, sourceSha } };
    }
    if (target !== undefined) {
      const retry = update.downloadedVersion === null && update.errorContext === "download";
      const detail = jones?.phase === "error" ? update.message : null;
      return {
        _tag: "Update",
        version: updateVersion,
        target,
        ...(retry
          ? {
              retryMessage:
                detail ?? m(msg("The update download failed. Try downloading it again.")),
            }
          : {}),
      };
    }
  }
  // A newer release can know a key this one refuses; an older one or the releases page cannot help.
  if (kind === "managed-policy") return { _tag: "ManagedPolicy" };
  if (update.enabled && (update.status === "idle" || update.status === "checking")) {
    return { _tag: "Checking" };
  }
  return { _tag: "Releases" };
}

const actionLink = (action: string, label: string, primary = false) =>
  `<a class="button${primary ? " primary" : ""}" href="${ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`;

function updateKey(offer: RecoveryUpdateOffer) {
  return JSON.stringify([offer.version, offer.target]);
}

function matchesShownUpdate(shown: RecoveryUpdateOffer, current: StartupRecoveryOffer) {
  return current._tag === "Update" && updateKey(shown) === updateKey(current);
}

function describeOffer(offer: StartupRecoveryOffer): { text: string; label?: string } {
  switch (offer._tag) {
    case "Checking":
      return { text: m(msg("Checking for a newer version…")) };
    case "Update": {
      const { version, target, retryMessage } = offer;
      if (target.kind === "install") {
        return {
          text: m(msg`Version ${{ version }} is ready to install.`),
          label: m(msg("Restart to update")),
        };
      }
      const text =
        retryMessage ?? m(msg`Version ${{ version }} is available. It can contain a fix.`);
      if (target.kind === "download") {
        return {
          text,
          label:
            retryMessage === undefined
              ? m(msg`Download ${{ version }}`)
              : m(msg`Retry download of ${{ version }}`),
        };
      }
      return {
        text,
        label:
          retryMessage === undefined
            ? m(msg`Update to ${{ version }}`)
            : m(msg`Retry update to ${{ version }}`),
      };
    }
    case "Downloading": {
      const downloading = m(msg`Downloading ${{ version: offer.version }}.`);
      return {
        text:
          offer.transfer !== undefined
            ? `${downloading} ${offer.transfer}`
            : offer.percent === null
              ? downloading
              : m(
                  msg`Downloading ${{ version: offer.version }} (${{ percent: String(Math.floor(offer.percent / 10) * 10) }}%).`,
                ),
      };
    }
    case "Restarting":
      return { text: m(msg("Restarting to update.")) };
    case "Unavailable":
      return {
        text:
          offer.version === null
            ? offer.reason
            : `${m(msg`Version ${{ version: offer.version }}.`)} ${offer.reason}`,
        label: "Copy install help",
      };
    // Jones: no upstream releases link; the offer copies Jones install help instead.
    case "Releases":
      return {
        text: JonesRemedies.startupRecoveryHelpSummary({}),
        label: "Copy install help",
      };
    case "ManagedPolicy":
      return {
        text: m(
          msg(
            "Your organization's managed policy stopped T3 Code from starting. Send the details below to your IT administrator.",
          ),
        ),
      };
  }
}

function buildStartupRecoveryHtml(input: {
  readonly appVersion: string;
  readonly failure: BackendStartupFailure;
  readonly description: string;
  readonly descriptionId: string;
  readonly action: string;
  readonly logDir: string;
}): string {
  const output = input.failure.output.trim();
  const footer =
    input.failure.kind === "incompatible-database"
      ? m(msg`Version ${{ version: input.appVersion }}. Logs: ${{ logDir: input.logDir }}`)
      : m(
          msg`Version ${{ version: input.appVersion }}. T3 Code tries again in the background. Logs: ${{ logDir: input.logDir }}`,
        );
  const title = escapeHtml(m(msg("T3 Code could not start")));
  return renderHtml(recoveryTemplate, {
    title,
    reason: escapeHtml(input.failure.reason),
    description: escapeHtml(input.description),
    descriptionId: input.descriptionId,
    action: input.action,
    copy: actionLink("copy", m(msg("Copy details"))),
    quit: actionLink("quit", m(msg({ context: "button, quits the app" })`Quit`)),
    output: escapeHtml(output.length > 0 ? output : m(msg("The server wrote no output."))),
    footer: escapeHtml(footer),
  });
}

/** Shows a self-contained error window while the primary backend fails to start, so a broken release still opens. */
export const listen: Effect.Effect<
  void,
  never,
  | DesktopState.DesktopState
  | DesktopUpdates.DesktopUpdates
  | DesktopEnvironment.DesktopEnvironment
  | ElectronApp.ElectronApp
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | Scope.Scope
> = Effect.gen(function* () {
  const { primaryBackendStartup, quitting } = yield* DesktopState.DesktopState;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const windowRef = yield* Ref.make(Option.none<Electron.BrowserWindow>());
  // The latest failure; a later report refreshes an open window with the current reason.
  const failureRef = yield* Ref.make(Option.none<BackendStartupFailure>());
  let documentNumber = 0;
  let updateInFlight = false;
  let notice = "";
  let rendered:
    | {
        readonly window: Electron.BrowserWindow;
        readonly key: readonly string[];
        readonly descriptionId: string;
        readonly loaded: Promise<void>;
        readonly update?: { readonly url: string; readonly offer: RecoveryUpdateOffer };
        text: string;
        pendingPatch?: { readonly text: string };
      }
    | undefined;
  let displayed: typeof rendered;
  type PressSource = "pointer" | "key";
  const presses = new Map<
    PressSource,
    {
      readonly offer: RecoveryUpdateOffer | undefined;
      released: boolean;
      changed: boolean;
    }
  >();
  const checkedRef = yield* Ref.make(false);
  let backendHasStarted = false;
  const { latest, changes: updateChanges } = yield* updates.subscribe;
  const updateStateRef = yield* Ref.make(latest);

  const render: Effect.Effect<void> = Effect.gen(function* () {
    const currentWindow = yield* Ref.get(windowRef);
    const failure = yield* Ref.get(failureRef);
    if (Option.isNone(currentWindow) || Option.isNone(failure) || currentWindow.value.isDestroyed())
      return;
    const window = currentWindow.value;
    const currentOffer = resolveStartupRecoveryOffer(
      yield* Ref.get(updateStateRef),
      failure.value.kind,
    );
    for (const press of presses.values()) {
      if (
        !press.released &&
        !press.changed &&
        press.offer &&
        !matchesShownUpdate(press.offer, currentOffer)
      ) {
        press.changed = true;
        notice = m(UPDATE_CHANGED);
      }
    }
    const description = describeOffer(currentOffer);
    const text = notice ? `${description.text} ${notice}` : description.text;
    const key = [
      failure.value.kind,
      failure.value.reason,
      currentOffer._tag,
      currentOffer._tag === "Downloading" ? currentOffer.version : description.text,
      currentOffer._tag === "Update" ? updateKey(currentOffer) : "",
      notice,
    ];
    const previous = rendered;
    if (previous?.window === window && previous.key.every((value, index) => value === key[index])) {
      if ((previous.pendingPatch?.text ?? previous.text) === text) return;
      const patch = { text };
      previous.pendingPatch = patch;
      // Patch only the transfer readout. The page stays script-disabled and navigation stays denied.
      const isCurrent = () =>
        rendered === previous && previous.pendingPatch === patch && !window.isDestroyed();
      void previous.loaded
        .then(async () => {
          if (!isCurrent()) return;
          const applied = await window.webContents.executeJavaScriptInIsolatedWorld(
            RECOVERY_DESCRIPTION_WORLD_ID,
            [
              {
                code: `(() => {
            const description = document.getElementById(${JSON.stringify(previous.descriptionId)});
            if (!description) return false;
            const text = ${JSON.stringify(patch.text)};
            if (description.textContent !== text) description.textContent = text;
            return true;
          })()`,
              },
            ],
          );
          if (applied !== true) throw new Error("The recovery description was not updated.");
          if (!isCurrent()) return;
          previous.text = patch.text;
          delete previous.pendingPatch;
        })
        .catch(() => {
          if (!isCurrent()) return;
          rendered = undefined;
          runFork(render);
        });
      return;
    }
    const descriptionId = `recovery-update-${++documentNumber}`;
    const updatePath = `update/${documentNumber}`;
    const update =
      currentOffer._tag === "Update"
        ? { url: `${ACTION_ORIGIN}/${updatePath}`, offer: currentOffer }
        : undefined;
    const html = buildStartupRecoveryHtml({
      appVersion: environment.appVersion,
      failure: failure.value,
      description: text,
      descriptionId,
      action:
        description.label === undefined
          ? ""
          : actionLink(update === undefined ? "releases" : updatePath, description.label, true),
      logDir: environment.logDir,
    });
    const loaded = window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const page = {
      window,
      key,
      descriptionId,
      loaded,
      text,
      ...(update === undefined ? {} : { update }),
    };
    rendered = page;
    void loaded.then(
      () => {
        if (rendered === page) displayed = page;
      },
      () => {
        if (rendered === page) rendered = undefined;
      },
    );
  });

  const runUpdate = Effect.fn("desktop.startupRecovery.runUpdate")(function* (
    shown: RecoveryUpdateOffer | undefined,
  ) {
    yield* logInfo("startup recovery action", { action: "update" });
    const failure = yield* Ref.get(failureRef);
    if (Option.isNone(failure)) return;
    const kind = failure.value.kind;
    const before = yield* updates.getState;
    if (
      shown === undefined ||
      !matchesShownUpdate(shown, resolveStartupRecoveryOffer(before, kind))
    ) {
      notice = m(UPDATE_CHANGED);
      yield* Ref.set(updateStateRef, before);
      yield* render;
      return;
    }
    notice = "";
    const refused = Effect.fn("desktop.startupRecovery.updateRefused")(function* (
      action: "download" | "restart",
    ) {
      const latest = yield* updates.getState;
      notice = !matchesShownUpdate(shown, resolveStartupRecoveryOffer(latest, kind))
        ? m(UPDATE_CHANGED)
        : action === "download"
          ? m(msg("Download did not start. Try again or copy the failure details."))
          : m(msg("Restart did not start. Try again or copy the failure details."));
      yield* Ref.set(updateStateRef, latest);
      yield* render;
    });
    const { target } = shown;
    if (target.kind === "download") {
      const download = updates.downloadSelected?.(target.selection);
      if (download === undefined || !(yield* download).accepted) yield* refused("download");
      return;
    }
    if (target.kind === "install") {
      if (!(yield* updates.installPrepared(shown.version, target.stagedHandle)).accepted)
        yield* refused("restart");
      return;
    }
    let state = before;
    if (state.downloadedVersion === null) {
      const download = yield* updates.download;
      if (!download.completed) {
        if (!download.accepted) yield* refused("download");
        return;
      }
      state = download.state;
    }
    if (state.downloadedVersion !== null && isRecoveryUpdate(state, state.downloadedVersion)) {
      if (!(yield* updates.installPrepared(state.downloadedVersion)).accepted)
        yield* refused("restart");
    }
  });

  const runAction = Effect.fn("desktop.startupRecovery.runAction")(function* (
    action: StartupRecoveryAction,
  ) {
    yield* logInfo("startup recovery action", { action });
    switch (action) {
      case "releases":
        yield* electronShell.copyText(
          JonesRemedies.startupRecoveryHelpDetails({
            appVersion: environment.appVersion,
          }),
        );
        return;
      case "copy": {
        const failure = yield* Ref.get(failureRef);
        if (Option.isNone(failure)) return;
        yield* electronShell.copyText(
          `T3 Code ${environment.appVersion} (${environment.platform} ${environment.processArch}) could not start.\n${failure.value.reason}\n\n${failure.value.output}`,
        );
        return;
      }
      case "quit":
        yield* electronApp.quit;
        return;
    }
  });

  const show = Effect.fn("desktop.startupRecovery.show")(
    function* () {
      if (yield* Ref.get(quitting)) return;
      // A visible boot shell still needs recovery if the backend has never started.
      const main = yield* electronWindow.main;
      if (
        backendHasStarted &&
        !Option.exists(
          yield* Ref.get(failureRef),
          (failure) => failure.kind === "incompatible-database",
        ) &&
        Option.isSome(main) &&
        !main.value.isDestroyed() &&
        main.value.isVisible()
      )
        return;
      const priorUpdate = yield* Ref.get(updateStateRef);
      if (priorUpdate.downloadedVersion !== null) {
        const currentUpdate = yield* updates.getState;
        yield* Ref.update(updateStateRef, (state) =>
          state === priorUpdate ? currentUpdate : state,
        );
      }
      const existing = yield* Ref.get(windowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        yield* render;
        yield* electronWindow.reveal(existing.value);
        return;
      }
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      const window = yield* electronWindow.create(
        {
          width: 640,
          height: 480,
          minWidth: 420,
          minHeight: 320,
          show: false,
          title: m(msg("T3 Code could not start")),
          autoHideMenuBar: true,
          backgroundColor: shouldUseDarkColors ? "#000000" : "#ffffff",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            javascript: false,
          },
        },
        { auxiliary: true },
      );
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      const beginPress = (source: PressSource) => {
        if (rendered?.window !== window) return;
        for (const [previous, press] of presses) if (press.released) presses.delete(previous);
        const offer = displayed?.window === window ? displayed.update?.offer : undefined;
        presses.set(source, { offer, released: false, changed: false });
      };
      const endPress = (source: PressSource) => {
        const press = presses.get(source);
        if (rendered?.window === window && press) press.released = true;
      };
      // Capture input in the main process. The recovery document keeps scripts disabled.
      window.webContents.on("before-mouse-event", (_event, mouse) => {
        if (mouse.button !== "left") return;
        if (mouse.type === "mouseDown") beginPress("pointer");
        if (mouse.type === "mouseUp") endPress("pointer");
      });
      window.webContents.on("before-input-event", (event, input) => {
        if (input.key !== "Enter" || input.isComposing) return;
        if (input.type === "keyUp") endPress("key");
        if (input.type !== "keyDown") return;
        if (input.isAutoRepeat) event.preventDefault();
        else beginPress("key");
      });
      window.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        if (url.startsWith(`${ACTION_ORIGIN}/update/`)) {
          const page = rendered;
          if (updateInFlight || page?.window !== window) return;
          const candidate = page.update?.url === url ? page.update.offer : undefined;
          let shown = candidate;
          for (const [source, press] of presses) {
            if (
              press.changed ||
              (candidate && (!press.offer || !matchesShownUpdate(press.offer, candidate)))
            )
              shown = undefined;
            if (press.released) presses.delete(source);
          }
          updateInFlight = true;
          runFork(
            runUpdate(shown).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  updateInFlight = false;
                }),
              ),
            ),
          );
          return;
        }
        const action = STARTUP_RECOVERY_ACTIONS.find((name) => url === `${ACTION_ORIGIN}/${name}`);
        if (action !== undefined) runFork(runAction(action));
      });
      window.once("ready-to-show", () => {
        if (!window.isDestroyed()) window.show();
      });
      window.once("closed", () => {
        if (rendered?.window === window) rendered = undefined;
        if (displayed?.window === window) displayed = undefined;
        presses.clear();
        runFork(
          Ref.update(windowRef, (current) =>
            Option.exists(current, (opened) => opened === window) ? Option.none() : current,
          ),
        );
      });
      yield* Ref.set(windowRef, Option.some(window));
      yield* render;
      yield* logInfo("startup recovery window shown");
    },
    Effect.catch((error) =>
      logWarning("could not show startup recovery", { errorTag: error._tag }),
    ),
  );

  const close = Effect.gen(function* () {
    const window = yield* Ref.getAndSet(windowRef, Option.none());
    if (Option.isSome(window) && !window.value.isDestroyed()) window.value.close();
  });

  const closeWhenMainReady = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(primaryBackendStartup))._tag !== "Ready") return;
    const main = yield* electronWindow.main;
    if (Option.isSome(main) && !main.value.isDestroyed() && main.value.isVisible()) yield* close;
  });

  yield* electronApp.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      window.on("show", () => runFork(closeWhenMainReady));
    },
  );

  yield* updateChanges.pipe(
    Stream.runForEach((state) => Ref.set(updateStateRef, state).pipe(Effect.andThen(render))),
    Effect.forkScoped,
  );

  yield* SubscriptionRef.changes(primaryBackendStartup).pipe(
    Stream.runForEach(
      Effect.fn("desktop.startupRecovery.onStartupChange")(function* (startup) {
        if (startup._tag === "Ready") {
          backendHasStarted = true;
          yield* Ref.set(failureRef, Option.none());
          yield* closeWhenMainReady;
          return;
        }
        if (startup._tag !== "Failing") return;
        const { _tag, ...failure } = startup;
        const previous = yield* Ref.getAndSet(failureRef, Option.some(failure));
        if (Option.isSome(previous)) {
          // A specific refusal after a crash opens the window even over a running app.
          if (previous.value.kind !== failure.kind) {
            yield* show();
            return;
          }
          // Copy uses the latest output; only a new reason reloads the open window.
          if (previous.value.reason !== failure.reason) yield* render;
          return;
        }
        // The backend manager already logs each failure's reason.
        yield* logWarning("primary backend failing to start");
        yield* show();
        if (!(yield* Ref.getAndSet(checkedRef, true))) {
          yield* updates.check("startup-recovery").pipe(Effect.forkScoped);
        }
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("startup recovery stopped", cause).pipe(
        Effect.annotateLogs({ component: "desktop-startup-recovery" }),
      ),
    ),
    Effect.forkScoped,
  );

  // macOS keeps running with no windows; the Dock icon must bring the error back.
  yield* electronApp.on("activate", () => {
    runFork(
      Ref.get(failureRef).pipe(
        Effect.flatMap((failure) => (Option.isSome(failure) ? show() : Effect.void)),
      ),
    );
  });
});
