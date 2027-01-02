// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.
// Screencasts ignore emulated device scale; real 2x keeps captures sharp.
// --disable-gpu uses cheaper software compositing while preserving SwiftShader WebGL.
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BrowserProfile,
  BrowserProfileId,
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  findBrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
  FILL_PREVIEW_VIEWPORT,
  PreviewViewportSetting as PreviewViewportSettingSchema,
  PreviewViewportSize,
  type PreviewAdjustInput,
  PreviewClearProfileError,
  PreviewControlRequiredError,
  PREVIEW_TITLE_MAX_LENGTH,
  truncatePreviewTitle,
  type PreviewReportProfilesInput,
  PreviewSessionLookupError,
  type PreviewReportStatusInput,
  type PreviewEvent,
  type PreviewNavStatus,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  type PreviewAppearancePreference,
} from "@t3tools/contracts/preview";
import type {
  PrivateReleaseNotice,
  PrivateSignInInput,
} from "@t3tools/contracts/jones/privateSignIn";
import type { PreviewSaveDownloadInput } from "@t3tools/contracts/jones/previewDownloads";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAutomationActionEvent,
  type PreviewAutomationClickInput,
  type PreviewAutomationDialogInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationLoadError,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationOpenInput,
  type PreviewAutomationPressInput,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotPixels,
  type PreviewAutomationStatus,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import { AgentScope, agentScopeLauncherScript } from "@t3tools/shared/AgentScope";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { appLinkUrl } from "@t3tools/shared/appLinks";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type {
  BrowserContext,
  CDPSession,
  ConsoleMessage,
  Download,
  FileChooser,
  Frame,
  Page,
} from "playwright-core";

import { PENDING_ATTACHMENT_THREAD_SEGMENT } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewManager from "./Manager.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import {
  grantPreviewPermissions,
  pagePainting,
  presentAsChrome,
  ServerBrowserContexts,
} from "./ServerBrowserContexts.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
import {
  makePrivateSignIn,
  privateTabStatus,
  watchPrivateNavigation,
  type PrivateRelease,
  PrivatePageChanged,
} from "../jones/previewPrivacy/PrivateSignIn.ts";
import * as PrivateSignInWake from "../jones/previewPrivacy/PrivateSignInWake.ts";
import { makeSignInCopies, type SignInSource } from "../jones/previewPrivacy/SignInCopies.ts";
import {
  saveDownloadToThread,
  UnfinishedDownloads,
} from "../jones/previewDownloads/saveDownload.ts";
import { SubmissionSettle, ViewerInputSequence } from "../jones/previewHandoff/SubmissionSettle.ts";
import type {
  PreviewHandoffOutcome,
  PreviewStreamControlPhase,
  PreviewTabEngineInfo,
  PreviewTabStoreClass,
} from "@t3tools/contracts/jones/browserHandoff";
import { makeGoneTabs, tabHealth } from "../jones/previewHealth/tabHealth.ts";
import { IsolatedContext, makeTabHandoff } from "../jones/previewHandoff/TabHandoff.ts";
import { installPdfDocumentNavigation, isPdfAssetUrl } from "./PdfDocumentNavigation.ts";
import { rawAsset } from "../rawAsset.ts";

type ServerBrowserContextsLike = Pick<
  ServerBrowserContexts,
  "contextFor" | "scratchPage" | "connectDesktopPage" | "clearProfile" | "close"
> & {
  /** Names the browser that holds a context, for people. */
  readonly engineLabel?: (context: BrowserContext) => string | undefined;
  readonly engineInfo?: (context: BrowserContext) => PreviewTabEngineInfo | undefined;
  /** Reports a new page whose first frame this browser leaves out of a running screencast. */
  readonly onFirstPaint?: (
    context: BrowserContext,
    cdp: CDPSession,
    refresh: () => void,
  ) => Promise<void>;
  /** Whether a resized page is drawn at its window's size until its own size is sent again. */
  readonly drawsWindowAfterResize?: (context: BrowserContext) => boolean;
};

interface ServerBrowserContextsFactory {
  readonly create: (
    options: ConstructorParameters<typeof ServerBrowserContexts>[0],
  ) => ServerBrowserContextsLike;
  readonly grantPreviewPermissions: typeof grantPreviewPermissions;
  readonly presentAsChrome: typeof presentAsChrome;
}

export const ServerBrowserContextsProvider = Context.Reference<ServerBrowserContextsFactory>(
  "t3/preview/ServerBrowser/ServerBrowserContextsProvider",
  {
    defaultValue: () => ({
      create: (options) => new ServerBrowserContexts(options),
      grantPreviewPermissions,
      presentAsChrome,
    }),
  },
);

const SERVER_HOST_CLIENT_ID = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
// Each client's report is capped, but the saved catalog is their union, so it has no cap.
const SavedProfilesJson = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Array(BrowserProfile), defaultProfileId: BrowserProfileId }),
);
const decodeSavedProfiles = Schema.decodeUnknownEffect(SavedProfilesJson);
const encodeSavedProfiles = Schema.encodeSync(SavedProfilesJson);
const RENDER_SCALE = 2;
// Chromium sends its next frame once one is acked, so the spacing of acks caps viewers near
// 30 fps however many unacked frames the host allows (headless Chromium three, desktop one).
const SCREENCAST_ACK_INTERVAL_MS = 33;
const SCREENCAST_SETTLE_MS = 200;
const SCREENCAST_MOTION_FRAMES = 4;
const SCREENCAST_MOTION_WINDOW_MS = 300;
const SCREENCAST_MOTION_QUALITY = 50;
const HOST_RECONNECT_DELAY = "1 second";
const DESKTOP_ATTACH_TIMEOUT = "10 seconds";
// A viewer still is best-effort; a capture Chromium never answers must not hold the capture lock.
const VIEWER_STILL_TIMEOUT_MS = 2_000;
const VIEWER_OUTPUT_LIMIT = 64;
const RECORDING_SCREENCAST = { format: "jpeg", quality: 90, everyNthFrame: 1 } as const;
const RECORDING_BINARY_EXPORT_MIN_BYTES = 8 * 1024 * 1024;
const RECORDING_DOWNLOAD_TIMEOUT_MS = 5_000;
const decodeViewportSetting = Schema.decodeUnknownSync(PreviewViewportSettingSchema);
const AGENT_CURSOR_MOVE_MS = 160;
const AGENT_CURSOR_CLICK_LEAD_MS = 40;
/** A dialog blocks page script, so a desktop size read gives up after this. */
const DESKTOP_VIEWPORT_READ_TIMEOUT = "1 second";
/**
 * A screencast that never acknowledges a pause or resume holds the capture lock no
 * longer than this. Twice this plus the 10 second snapshot deadline fits the broker's
 * 15 second budget.
 */
const SCREENCAST_SETTLE_TIMEOUT_MS = 2000;
/** A desktop page that keeps its size draws nothing on a resize, so the wait gives up. */
const DESKTOP_RESIZE_WAIT_MS = 1000;
/** Answered only once the guest paints a frame; one pixel keeps it cheap. */
const DESKTOP_PAINT_CAPTURE = {
  format: "jpeg",
  quality: 1,
  clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
} as const;
// A revealed tab's client opens the panel and attaches its stream a few round trips later, remote ones included.
const REVEAL_VIEWER_WAIT_MS = 1000;
// A desktop panel's shown report waits on the renderer's layout, which a busy machine can push past a second.
const REVEAL_DESKTOP_SHOWN_WAIT_MS = 3000;
const NOT_VISIBLE_REASON =
  "No client has this tab on screen: the user is not looking at this thread, or its browser panel shows something else. The tab stays in this thread's browser panel. If the user should see it, tell them to open it there; opening it again will not show it.";

const DESKTOP_MISSED_WARNING =
  "The desktop app did not take this tab, usually because no T3 Code window is open. It runs in T3's separate headless browser, which does not share the desktop app's sign-ins or cookies, and some sites refuse to sign in there. If the page needs the user's accounts, ask them to open the T3 Code window, then open the page again in a new tab (reuseExistingTab false).";

const sleepUntil = (deadline: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));

const EDITABLE_AT_POINT_SCRIPT = rawAsset("preview/editableAtPoint.raw.js");
// Larger selects keep the real press: their options would not fit the 8 MB viewer socket bound.
const SELECT_MENU_OPTION_LIMIT = 10_000;
const SELECT_MENU_LABEL_LIMIT = 150;
/**
 * Guards the dropdown select at a viewport point so the trusted press that follows runs page
 * handlers, then is cancelled after them; `pressed` records whether the page cancelled it first.
 * Follows same-origin frames; returns null where the native popup should open, including selects
 * in cross-origin, sandboxed, or rotated and skewed frames.
 */
const GUARD_SELECT_AT_POINT_SCRIPT = rawAsset("preview/guardSelectAtPoint.raw.js");
/** Describes a pressed select in viewport CSS px and keeps the offered options. */
const OFFER_SELECT_MENU_SCRIPT = rawAsset("preview/offerSelectMenu.raw.js");
const CHOOSE_SELECT_OPTION_SCRIPT = rawAsset("preview/chooseSelectOption.raw.js");
const UNATTACHED_FILL_VIEWPORT = { width: 1280, height: 800 } as const;
const NAVIGATION_TIMEOUT_MS = 15_000;
const DESKTOP_SETUP_TIMEOUT_MS = 15_000;
// Status reads run in the renderer; a busy page must not hold a status past the broker's grace.
const STATUS_READ_MS = 250;
const VIEWER_NAVIGATION_OPTIONS = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
const ACTION_TIMELINE_LIMIT = 50;

export class ServerBrowserTabNotFoundError extends Schema.TaggedError<ServerBrowserTabNotFoundError>()(
  "ServerBrowserTabNotFoundError",
  { threadId: Schema.String, tabId: Schema.String },
) {
  override get message(): string {
    return "The server preview tab does not exist.";
  }
}

const isTabNotFound = Schema.is(ServerBrowserTabNotFoundError);
const isPrivatePageChanged = Schema.is(PrivatePageChanged);
const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);
const isHostSetupError = Schema.is(
  Schema.Union([
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
    PreviewBrowserHost.PreviewBrowserRootError,
  ]),
);

class ServerBrowserDownloadsCleanupError extends Schema.TaggedError<ServerBrowserDownloadsCleanupError>()(
  "ServerBrowserDownloadsCleanupError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The server preview could not clear earlier downloads.";
  }
}

export class ServerBrowserLaunchError extends Schema.TaggedError<ServerBrowserLaunchError>()(
  "ServerBrowserLaunchError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The server preview browser could not start.";
  }
}

export type ServerBrowserViewerOutput =
  | {
      readonly _tag: "frame";
      readonly isCurrent?: () => boolean;
      readonly data: Uint8Array;
      readonly ack: Effect.Effect<void>;
      /** Called once the viewer has the frame, unlike `ack`, which a fast link runs early. */
      readonly onReceived?: () => void;
    }
  | { readonly _tag: "viewport"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "control";
      readonly canOperate: boolean;
      readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
      readonly generation: number;
      readonly phase?: PreviewStreamControlPhase;
      readonly handoffOutcome?: PreviewHandoffOutcome;
      readonly holdRemainingMs?: number;
      readonly lastInputSeq?: number;
      readonly droppedInputs?: number;
      readonly privateReleaseFailed?: boolean;
      readonly privateReleaseNotice?: "changed" | "cleared";
      readonly releaseWarningId?: string;
      readonly dialog: {
        readonly dialogId: string;
        readonly type: string;
        readonly message: string;
        readonly defaultValue: string;
        readonly authChallengeId?: string;
      } | null;
    }
  | {
      readonly _tag: "probe";
      readonly x: number;
      readonly y: number;
      readonly editable: boolean;
    }
  | { readonly _tag: "clipboard"; readonly text: string }
  | {
      readonly _tag: "pointer";
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    }
  | {
      readonly _tag: "fileChooser";
      readonly id: string;
      readonly multiple: boolean;
      readonly accept: string;
    }
  | { readonly _tag: "fileChooserClosed"; readonly id: string }
  | {
      readonly _tag: "selectMenu";
      readonly id: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
      readonly selectedIndex: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | { readonly _tag: "selectMenuClosed"; readonly id: string }
  | { readonly _tag: "popup"; readonly tabId: string }
  | {
      readonly _tag: "download";
      readonly id: string;
      readonly fileName: string;
      readonly sizeBytes: number;
    }
  | { readonly _tag: "gone" }
  | { readonly _tag: "reconnect" };

export interface ServerBrowserViewer {
  readonly output: Queue.Dequeue<ServerBrowserViewerOutput>;
  readonly mayView?: () => boolean;
  readonly input: (message: unknown) => Effect.Effect<void>;
  readonly enqueueInput?: (message: unknown) => Promise<void>;
  readonly setPaused: (paused: boolean) => Effect.Effect<void>;
  /** Changes the frame size cap without detaching, so control stays with this viewer. */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => Effect.Effect<void>;
}

export type ProfileReporter = (input: PreviewReportProfilesInput) => Effect.Effect<void>;

export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly attachViewer: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly viewerSessionId?: string;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
      readonly canOperate: boolean;
      readonly paused?: boolean;
    }) => Effect.Effect<
      ServerBrowserViewer,
      ServerBrowserTabNotFoundError | ServerBrowserLaunchError,
      Scope.Scope
    >;

    readonly answerFileChooser: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly viewerSessionId?: string;
      readonly chooserId: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly buffer: Buffer;
      }>;
    }) => Effect.Effect<boolean>;
    readonly openDownload: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly viewerSessionId?: string;
      readonly downloadId: string;
    }) => Effect.Effect<Option.Option<{ readonly path: string; readonly fileName: string }>>;

    readonly clearProfile: (profileId: string) => Effect.Effect<void, PreviewClearProfileError>;

    readonly profileReporter: Effect.Effect<ProfileReporter, never, Scope.Scope>;

    /** Jones: a person starts or ends private sign-in. No agent tool may call this. */
    readonly setPrivateSignIn: (
      input: PrivateSignInInput,
      viewerSessionId?: string,
    ) => Effect.Effect<
      void | PrivateReleaseNotice,
      PreviewSessionLookupError | PreviewControlRequiredError
    >;
  }
>()("t3/preview/ServerBrowser") {}

interface PageSize {
  readonly width: number;
  readonly height: number;
}

/** An unknown size differs from nothing. */
const sizesDiffer = (left: PageSize | null | undefined, right: PageSize | null | undefined) =>
  !!left && !!right && (left.width !== right.width || left.height !== right.height);

interface SentFrame {
  readonly size: PageSize | null;
  /** The first frame of a new page size. */
  readonly resized: boolean;
}

interface ViewerState {
  readonly sessionId: string;
  readonly privacyChanged: () => void;
  readonly sequence: ViewerInputSequence;
  readonly id: string;
  readonly canOperate: boolean;
  readonly pressedKeys: Map<string, { key: string; code: string }>;
  readonly pressedButtons: Map<"left" | "middle" | "right", { x: number; y: number }>;
  /** Handle for the guarded select under a held left press; its release offers the menu. */
  selectPress: string | null;
  /** Handle for the select and options this viewer was last offered; only that offer answers. */
  selectMenu: {
    readonly id: string;
    readonly objectId: string;
    readonly session: CDPSession;
  } | null;
  readonly push: (output: ServerBrowserViewerOutput) => void;
  readonly pause: () => Promise<void>;
  readonly resume: () => Promise<void>;
  /** Gives up control once the viewer's own input is done. */
  readonly release: () => Promise<void>;
  paused: boolean;
  scrolledAt: number;

  requestedSize: { width: number; height: number; order: number } | null;
}

interface EncoderWindow {
  __t3Recorder: {
    cursor(x: number, y: number, click: boolean): void;
    frame(data: string, width: number): Promise<boolean>;
    stop(): Promise<{ mimeType: string | null; count: number; bytes: number }>;
    chunk(index: number): Promise<string>;
    download(): void;
  };
}

interface Recording {
  readonly encoder: Page;
  readonly session: CDPSession;
  readonly startedAt: string;
  readonly framesInFlight: Set<Promise<void>>;
  screencastParams: Promise<void>;
  stopping: boolean;
  crashed: boolean;
}

const recorderCrashed = (stage: string) =>
  new ServerBrowserPage.ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: `The recording encoder crashed ${stage}; the recording was discarded.`,
  });

interface DialogResponse {
  readonly accept: boolean;
  /** Older clients do not name the dialog they answer. */
  readonly dialogId?: string | undefined;
  readonly promptText?: string | undefined;
  readonly authChallengeId?: string | undefined;
  readonly username?: string;
  readonly password?: string;
}

interface PendingDialog {
  readonly dialogId: string;
  readonly authChallengeId?: string;
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
  readonly accept: (input: DialogResponse) => Promise<void>;
  readonly dismiss: () => Promise<void>;
}

interface ServerTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly frameSessions: Map<Frame, CDPSession>;
  /** Copy reads run in key order, outside the input queue. */
  copyReads: Promise<void>;
  /** When the last copy or cut key was acknowledged; the next one starts after it. */
  copyKeyedUntil: number;
  readonly createdAt: number;
  usedAt: number;
  /** Jones: like `usedAt`, but asking for status is no use, so it cannot change the default tab. */
  actedAt: number;
  readonly viewers: Set<ViewerState>;
  onViewerActive: (() => void) | null;
  readonly consoleEntries: Array<PreviewAutomationConsoleEntry>;
  readonly networkEntries: Array<PreviewAutomationNetworkEntry>;
  /** Requests the page made before the server listened, as last read from the page. */
  earlierRequests: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: Array<PreviewAutomationActionEvent>;
  readonly control: SessionControl;
  agentOperating: boolean;
  fileChooserIntercepted: boolean;
  readonly onFileChooser: (chooser: FileChooser) => void;

  readonly submission: SubmissionSettle;
  readonly engine: PreviewTabEngineInfo;
  readonly storeClass: PreviewTabStoreClass;
  readonly profileName: string;
  automationViewport: { width: number; height: number };
  droppedInputs: number;
  readonly isolatedContext: IsolatedContext | undefined;
  readonly releaseContext: (() => Promise<void>) | undefined;

  readonly desktop: { readonly close: () => Promise<void> } | null;
  /** A desktop app was connected but did not take the tab, so it runs without the user's profile. */
  readonly desktopMissed: boolean;
  readonly profileId: string | undefined;
  readonly openerTabId: string | undefined;

  readonly downloads: Array<ServerDownload>;
  /** Jones: downloads still running or failed, which have no file to open or save. */
  readonly unfinishedDownloads: UnfinishedDownloads;
  fileChooser: {
    readonly id: string;
    readonly chooser: FileChooser;
    readonly accept: string;
    readonly offeredTo: string | null;
  } | null;
  dialog: PendingDialog | null;
  /** Released when an HTTP auth challenge holds a navigation until it is answered. */
  readonly authWaiters: Set<() => void>;
  setting: PreviewViewportSetting;
  /** The setting a desktop tab was last sized for; `setting` may run ahead of it. */
  desktopSetting: PreviewViewportSetting;
  colorScheme: PreviewAppearancePreference;
  zoomFactor: NonNullable<PreviewSessionSnapshot["zoomFactor"]>;
  /** Set once a resize is done, unlike Playwright's size, which changes before the page does. */
  announcedSize: PageSize | null;
  /** Last usable CSS size measured on the desktop. */
  desktopViewport: { readonly width: number; readonly height: number } | null;
  desktopViewportRead: Promise<ServerTab["desktopViewport"]>;
  /** A read queued behind `desktopViewportRead`, shared by every caller that waits for it. */
  desktopViewportNext: Promise<ServerTab["desktopViewport"]> | null;
  /** A page resize or load since the last read started; status measures again. */
  desktopViewportStale: boolean;
  /** Counts page resizes, loads and dialog closes, so a caller can tell one landed during a read. */
  desktopViewportChanges: number;
  desktopViewportMeasuredChanges: number;
  /** Settles at the desktop page's next main-frame resize. */
  desktopResize: PromiseWithResolvers<void>;
  /** The last resize failed undrawn, so the tab's setting is a size the page never took. */
  desktopResizeUndrawn: boolean;
  readonly privateNavigation: ReturnType<typeof watchPrivateNavigation>;
  openingPopups: number;
  loading: boolean;
  loadError: PreviewAutomationLoadError | undefined;
  /** The renderer crash this page died of, or the one the page it replaced died of. */
  crash: PreviewAutomationLoadError | undefined;
  /** What Reload loads after a crash; the reported URL is shortened and drops data payloads. */
  crashRetry: { readonly url: string; readonly epoch: symbol | undefined } | undefined;
  closing: boolean;
  /** What dropping the tab told its viewers, for one that was still attaching. */
  ended: "gone" | "reconnect" | null;
  /** Released when the tab ends, for attach steps still waiting on its page. */
  readonly endWaiters: Set<() => void>;
  recording: Recording | null;
  initialNavigation: Promise<void> | null;
  pendingInitialRequestUrl: string | null;
  navigationGeneration: number;
  stoppedGeneration: number | null;
  /** The reported title a watch in the main document's isolated world waits to change from. */
  titleWatch: { readonly contextId: number; readonly title: string } | null;
  lastReport: PreviewReportStatusInput | null;

  abortedNavigation: {
    readonly url: string;
    readonly request: object;
    readonly generation: number;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null;

  /** Agent starts still queued or running, so a stop sent meanwhile waits its turn. */
  pendingRecordingStarts: number;
  recordingStart: Promise<Recording> | null;
  captureLock: Promise<void>;
  capturing: number;

  /** Absent for a desktop page, which its window paints. */
  readonly setPainting: ((painting: boolean) => void) | undefined;
  painting: boolean;
  /** When someone last started or stopped to need the page. */
  neededAt: number;
  /** Pieces of work on the page now. A page that does not paint never answers a click. */
  working: number;
  /** Settles once a page that paints again has caught up. */
  caughtUp: Promise<unknown>;
}

interface ServerDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
  /** A download that crossed a private interval must not pass to a later controller. */
  readonly privateOwner?: string;
  readonly private: boolean;
}

/** Read-only operations remain available during human control; evaluate requires control because scripts can mutate the page. */
const READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

const tabSettled = (tab: ServerTab) =>
  tab.control.controller === null &&
  !tab.control.held &&
  !tab.control.hasPendingNavigation &&
  !tab.loading &&
  tab.submission.pendingMutationCount === 0;

const AGENT_TAB_LIMIT = 8;
const SERVER_TAB_LIMIT = 32;
const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
const IDLE_SWEEP_INTERVAL = "1 minute";
/** Longer than almost every pause between two steps of an agent. */
const UNWATCHED_PAINT_MS = 2 * 60 * 1000;

const DOWNLOAD_LIMIT = 20;
const ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS = 5_000;
const PAGE_CLOSE_GRACE_MS = 5_000;
const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

const pushBounded = <A>(
  buffer: Array<A>,
  entry: A,
  limit = ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
) => {
  buffer.push(entry);
  if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
};

const viewportSettingsEqual = (left: PreviewViewportSetting, right: PreviewViewportSetting) =>
  left._tag === right._tag &&
  (left._tag === "fill" ||
    (right._tag !== "fill" && left.width === right.width && left.height === right.height));

const fixedViewportSize = (setting: PreviewViewportSetting) =>
  setting._tag === "fill" ? null : { width: setting.width, height: setting.height };

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const num = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const modifiersOf = (message: Record<string, unknown>) => {
  const value = num(message.modifiers);
  return Number.isInteger(value) && value >= 0 && value < 16 ? value : 0;
};

// Linux/headless Chromium needs commands for Cmd editing shortcuts and Ctrl copy/cut.
const editingCommand = (key: string, modifiers: number) => {
  const modifier = modifiers & 0b0111;
  if (modifier !== 2 && modifier !== 4) return null;
  const lower = key.toLowerCase();
  const command =
    lower === "c"
      ? "copy"
      : lower === "x"
        ? "cut"
        : modifier !== 4
          ? null
          : lower === "a"
            ? "selectAll"
            : lower === "z"
              ? modifiers & 8
                ? "redo"
                : "undo"
              : null;
  return command ? { commands: [command] } : null;
};

const TITLE_WORLD = "t3-preview-title";
const TITLE_BINDING = "__t3PreviewTitleChanged";
const titleTemplate = rawAsset("preview/titleChange.raw.js");
// Observe root replacement without subscribing to body subtree mutations.
const titleChange = (reported: string) =>
  titleTemplate
    .replace("__limit__", String(PREVIEW_TITLE_MAX_LENGTH))
    .replace("__binding__", TITLE_BINDING)
    .replace("__reported__", () => JSON.stringify(reported));

const CLIPBOARD_WORLD = "t3-preview-clipboard";
// Chromium shares its clipboard across contexts; capture real copy/cut keys in a page-inaccessible world instead.
const CLIPBOARD_SCRIPT = rawAsset("preview/previewClipboard.raw.js");

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };
  const manager = yield* PreviewManager.PreviewManager;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const signInWake = yield* PrivateSignInWake.PrivateSignInWake;
  const agentTurns = yield* (yield* PreviewAgentActivity.PreviewAgentActivity).changes;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const runSyncExit = Effect.runSyncExitWith(yield* Effect.context<never>());
  const launchServices = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
  >();
  // sudo resets the environment, so the command has to name this server's home.
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);
  const agentScope = yield* AgentScope;
  const launchersDir = NodePath.join(config.stateDir, "server-browser", "launchers");

  const tabs = new Map<string, ServerTab>();
  const handoff = makeTabHandoff();
  const goneTabs = makeGoneTabs();
  // Playwright's synthetic loading title can contain a provisional URL. Read
  // both fields atomically from the same committed document in an isolated world.
  const committedDocument = async (tab: ServerTab) => {
    const { frameTree } = await tab.cdp.send("Page.getFrameTree");
    const { executionContextId } = await tab.cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: TITLE_WORLD,
    });
    const { result, exceptionDetails } = await tab.cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      returnByValue: true,
      expression: "({ url: document.URL, title: document.title })",
    });
    const value = asRecord(result.value);
    if (exceptionDetails || typeof value?.url !== "string" || typeof value.title !== "string")
      throw new BrowserControlInterrupted();
    return {
      url: value.url,
      title: value.title,
      failed: !!frameTree.frame.unreachableUrl || value.url.startsWith("chrome-error://"),
    };
  };
  const committedTitle = async (tab: ServerTab, url: string) => {
    const document = await committedDocument(tab);
    return document.url === url && !document.failed ? document.title : "";
  };

  // Share the document the owner saw. A different address needs a fresh
  // decision. A second consecutive race must not trap the owner in a loop.
  const prepareRelease = async (tab: ServerTab, attempt: PrivateRelease, until: number) => {
    const key = tabKey(tab.threadId, tab.tabId);
    const stillPrivate = privacy.currentSignIn(key);
    const navigation = tab.privateNavigation;
    const check = () => {
      if (
        attempt.signal.aborted ||
        performance.now() >= until ||
        !stillPrivate() ||
        tabs.get(key) !== tab ||
        tab.closing ||
        tab.dialog ||
        tab.openingPopups ||
        tab.control.controller !== null
      )
        throw new BrowserControlInterrupted();
    };
    const prepare = async () => {
      while (true) {
        check();
        const commits = navigation.commits;
        const generation = tab.navigationGeneration;
        try {
          // Flush prior browser events before deciding whether Stop is necessary.
          await tab.cdp.send("Page.getNavigationHistory");
          check();
          const changed = attempt.changes !== navigation.changes;
          if (changed && !attempt.retry) {
            navigation.releaseWarningId = NodeCrypto.randomUUID();
            throw new PrivatePageChanged({ warningId: navigation.releaseWarningId });
          }
          await navigation.stopPending();
          check();
          if (navigation.pending || commits !== navigation.commits) continue;
          const document =
            changed || tab.crash || tab.loadError
              ? null
              : await navigation.read(() => committedDocument(tab));
          check();
          if (navigation.pending || commits !== navigation.commits) continue;
          if (changed || tab.crash || tab.loadError || document?.failed) {
            // Reload on Chromium's error page would replay the private request.
            await tab.page.goto("about:blank", { waitUntil: "load", timeout: 3000 });
            check();
            if (tab.page.url() !== "about:blank") throw new BrowserControlInterrupted();
            attempt.cleared ||= changed;
            attempt.changes = navigation.changes;
            tab.crash = tab.crashRetry = tab.loadError = undefined;
            continue;
          }
          if (!document) continue;
          await tab.cdp.send("Page.resetNavigationHistory");
          check();
          if (navigation.pending || commits !== navigation.commits) continue;
          const shared = await navigation.read(() => committedDocument(tab));
          const history = await tab.cdp.send("Page.getNavigationHistory");
          check();
          if (
            !shared ||
            navigation.pending ||
            commits !== navigation.commits ||
            generation !== tab.navigationGeneration ||
            shared.url !== document.url ||
            tab.page.url() !== shared.url ||
            shared.failed ||
            tab.loadError ||
            tab.crash
          )
            continue;
          // A child can append a joint entry between reset and read. Repeat
          // the reset without stopping the child or exposing earlier Back entries.
          if (
            history.entries.length > 1 &&
            history.entries.every((entry) => entry.url === shared.url)
          )
            continue;
          if (
            history.currentIndex !== 0 ||
            history.entries.length !== 1 ||
            history.entries[0]?.url !== shared.url
          )
            throw new BrowserControlInterrupted();
          // Retire delayed stops, failures and download timers.
          tab.navigationGeneration++;
          tab.loading = false;
          tab.pendingInitialRequestUrl = null;
          clearAbortedNavigation(tab);
          const navStatus: PreviewNavStatus =
            shared.url === "about:blank"
              ? { _tag: "Idle" }
              : {
                  _tag: "Success",
                  url: ServerBrowserPage.withoutDataPayload(shared.url).slice(0, 2048),
                  title: truncatePreviewTitle(shared.title),
                };
          return {
            navStatus,
            current: () =>
              !tab.closing &&
              !tab.openingPopups &&
              !tab.loading &&
              !tab.crash &&
              !tab.loadError &&
              !tab.dialog &&
              commits === navigation.commits &&
              !navigation.pending &&
              generation + 1 === tab.navigationGeneration &&
              tab.page.url() === shared.url,
          };
        } catch (error) {
          if (isPrivatePageChanged(error) || isBrowserControlInterrupted(error)) throw error;
          // Chrome briefly detaches the old document during a same-address reload.
          if (
            !navigation.pending &&
            commits === navigation.commits &&
            !String(error).includes("Not attached to an active page")
          )
            throw error;
        }
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new BrowserControlInterrupted()),
        Math.max(0, until - performance.now()),
      );
    });
    return Promise.race([prepare(), deadline]).finally(() => clearTimeout(timer));
  };
  const privacy = makePrivateSignIn<ServerTab>({
    tabs,
    isStreamed: (tab) => tab.desktop === null,
    controllerSession: (tab) =>
      [...tab.viewers].find((viewer) => viewer.id === tab.control.controller)?.sessionId,
    prepareRelease,
    publish: async (key, privateSignIn, navStatus): Promise<void> => {
      const becamePrivate = privateSignIn ? undefined : privacy.watch(key);
      const [threadId, tabId] = key.split("\u0000") as [string, string];
      return runPromise(
        manager
          .markPrivate({
            threadId: ThreadId.make(threadId),
            tabId,
            privateSignIn,
            ...(navStatus ? { navStatus } : {}),
            isCurrent: () => !becamePrivate?.(),
          })
          .pipe(Effect.ignore),
      );
    },
    discardRecording: async (tab) => {
      // One that is still starting has no recording to retire yet, so it goes once it does.
      void tab.recordingStart?.then(
        (recording) => retireRecording(tab, recording),
        Function.constVoid,
      );
      if (tab.recording) await retireRecording(tab, tab.recording);
    },
    releaseViewer: async (tab) => {
      const viewer = [...tab.viewers].find((entry) => entry.id === tab.control.controller);
      if (!viewer) return;
      await viewer.release();
      if (tab.control.controller !== null || tab.closing) throw new BrowserControlInterrupted();
    },
    changed: (tab, isPrivate) => {
      tab.lastReport = null;
      for (const viewer of tab.viewers) {
        if (isPrivate) viewer.sequence.beginPrivateSignIn();
        viewer.privacyChanged();
      }
      broadcastControl(tab);
    },
    askedSignInOver: (key, how) =>
      void runFork(signInWake.send(ThreadId.make(key.split("\u0000")[0]!), how)),
  });
  const pendingTabs = new Map<
    string,
    {
      readonly agentId: string | null;
      promise?: Promise<ServerTab>;
      /** Rejects once a desktop page has kept the setup waiting too long. */
      stalled?: Promise<never>;
    }
  >();

  /** Recording starts still finding their tab, which takes a while when its page is reopening. */
  const startsFindingTab = new Set<{
    readonly request: PreviewAutomationRequest;
    readonly found: Promise<ServerTab>;
  }>();

  const closedPendingTabs = new Set<string>();
  const adoptedPages = new Map<
    string,
    {
      readonly page: Page;
      readonly openerTabId: string;
      readonly desktopMissed: boolean;
      readonly isolatedContext: IsolatedContext | undefined;
      readonly releaseContext: (() => Promise<void>) | undefined;
    }
  >();
  const closedSessions = new Set<string>();
  let hostConnectionId: string | null = null;
  let viewerResizeOrder = 0;

  const contextsProvider = yield* ServerBrowserContextsProvider;
  const contexts = contextsProvider.create({
    profilesDir: NodePath.join(config.stateDir, "server-browser", "profiles"),
    idleBrowserMs: 5 * 60_000,
    executable: () => runPromise(previewBrowser.executable),
    chrome: { version: PreviewBrowser.VERSION, platform: host.platform },
    // An agent scope keeps Chrome out of the server's memory protection and OOM score.
    launcher: async (executable) => {
      const launch = await runPromise(
        agentScope.wrap({ command: executable, args: [], name: "preview-browser" }),
      );
      if (launch.command === executable) return undefined;
      await NodeFSP.mkdir(launchersDir, { recursive: true });
      const launcher = NodePath.join(launchersDir, NodeCrypto.randomUUID());
      await NodeFSP.writeFile(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      return { path: launcher, release: () => NodeFSP.rm(launcher, { force: true }) };
    },
    // Playwright's launch error drops Chrome's own output; its sandbox note survives.
    diagnose: (executable, cause) =>
      Effect.runPromiseWith(launchServices)(
        PreviewBrowserHost.diagnoseLaunchFailure({
          executable,
          setupCommand,
          output: /sandboxing failed/i.test(String(cause))
            ? PreviewBrowserHost.NO_SANDBOX_SIGNATURE
            : String(cause),
        }),
      ),
    onContextClose: (context) => {
      for (const tab of tabs.values()) {
        if (tab.page.context() === context) dropTab(tab, true);
      }
    },
  });

  // Playwright cannot reload a crashed page, so a fresh page takes over its tab.
  const reopenCrashedTab = async (tab: ServerTab) => {
    if (tab.desktop) return dropTab(tab, true);
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    // The raw retry target belongs only to the page. Diagnostics survive its replacement.
    const retry = { url: tab.page.url(), epoch: privacy.epoch(key) };
    const crash = {
      url: retry.epoch
        ? "about:blank"
        : ServerBrowserPage.withoutDataPayload(retry.url).slice(0, 2048),
      code: -2,
      description: "Page crashed",
    };
    tab.crash = crash;
    const reopening = (async () => {
      // The session must name the crash before a new page reads it, or it would load the URL again.
      await runPromise(
        manager
          .reportStatus({
            threadId: tab.threadId,
            tabId: tab.tabId,
            serverControlled: true,
            navStatus: { _tag: "LoadFailed", title: "", ...crash },
            canGoBack: false,
            canGoForward: false,
          })
          .pipe(Effect.ignore),
      );
      dropTab(tab, false, true);
      // A context that is still closing would take the new page down with it.
      await tab.releaseContext?.().catch(Function.constVoid);
      const { sessions } = await runPromise(manager.list({ threadId: tab.threadId }));
      const snapshot = sessions.find(
        (session) => session.tabId === tab.tabId && session.runtime === "server",
      );
      if (!snapshot) {
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      }
      return createTab(snapshot, retry);
    })().finally(() => {
      pendingTabs.delete(key);
      closedPendingTabs.delete(key);
    });
    // Reserved before the dead page leaves, so a lookup in between waits for its replacement.
    pendingTabs.set(key, { agentId: tab.control.agentId, promise: reopening });
    await reopening.catch(Function.constVoid);
  };

  const dialogStatus = (tab: ServerTab) =>
    tab.dialog
      ? {
          dialogId: tab.dialog.dialogId,
          type: tab.dialog.type,
          message: graphemePrefix(tab.dialog.message, 4_000),
          defaultValue: graphemePrefix(tab.dialog.defaultValue, 4_000),
          ...(tab.dialog.authChallengeId ? { authChallengeId: tab.dialog.authChallengeId } : {}),
        }
      : null;

  const updateFileChooserInterception = (tab: ServerTab) => {
    // Only agents and streamed controllers can answer intercepted uploads; native desktop views use the OS picker.
    const intercept = !tab.desktop || tab.agentOperating || tab.control.controller !== null;
    if (intercept === tab.fileChooserIntercepted) return;
    tab.fileChooserIntercepted = intercept;
    if (intercept) tab.page.on("filechooser", tab.onFileChooser);
    else tab.page.off("filechooser", tab.onFileChooser);
  };

  const broadcastControl = (
    tab: ServerTab,
    release?: PrivateReleaseNotice & { sessionId: string },
  ) => {
    updateFileChooserInterception(tab);
    for (const viewer of tab.viewers)
      viewer.push({
        _tag: "control",
        canOperate: viewer.canOperate,
        controller:
          tab.control.controller === viewer.id
            ? "you"
            : tab.control.controller !== null || (tab.control.held && !tab.dialog)
              ? "another-viewer"
              : tab.control.agentId !== null &&
                  !tab.control.held &&
                  !privacy.isPrivate(tabKey(tab.threadId, tab.tabId))
                ? "agent"
                : "unclaimed",
        generation: tab.control.generation,
        ...tab.control.handoffStatus,
        lastInputSeq: viewer.sequence.last,
        droppedInputs: viewer.sequence.dropped,
        ...(release && viewer.sessionId === release.sessionId
          ? {
              ...(release.outcome !== "cleared" ? { privateReleaseFailed: true } : {}),
              ...(release.outcome !== "failed" ? { privateReleaseNotice: release.outcome } : {}),
              ...(release.outcome === "changed" ? { releaseWarningId: release.warningId } : {}),
            }
          : {}),
        dialog: dialogStatus(tab),
      });
  };

  const endPrivateSignIn = async (
    key: string,
    sessionId: string,
    warningId?: string | null,
  ): Promise<PrivateReleaseNotice | void> => {
    const tab = tabs.get(key);
    const viewer = tab && [...tab.viewers].find((item) => item.id === tab.control.controller);
    try {
      if (await privacy.end(key, sessionId, warningId)) return { outcome: "cleared" };
    } catch (error) {
      if (!privacy.owns(key, sessionId)) throw error;
      // Preparing the page can fail after the owner's input has drained and control was released.
      if (
        viewer?.sessionId === sessionId &&
        tab?.control.controller === null &&
        tab.viewers.has(viewer)
      )
        await tab.control.take(viewer.id).catch(Function.constVoid);
      if (tab) broadcastControl(tab);
      return isPrivatePageChanged(error)
        ? { outcome: "changed", warningId: error.warningId }
        : { outcome: "failed" };
    }
  };

  const resolveDialog = async (tab: ServerTab, input: DialogResponse) => {
    const dialog = tab.dialog;
    if (!dialog) throw new Error("No dialog is pending.");
    if (
      dialog.authChallengeId !== input.authChallengeId ||
      (input.dialogId !== undefined && dialog.dialogId !== input.dialogId)
    ) {
      throw new Error("The browser dialog has changed. Read its current status before responding.");
    }
    // A wrong password is challenged again at once, and an abandoned request cannot be answered.
    if (dialog.type === "auth") tab.dialog = null;
    try {
      if (input.accept) await dialog.accept(input);
      else await dialog.dismiss();
      if (tab.dialog === dialog) tab.dialog = null;
    } finally {
      if (tab.dialog !== dialog) {
        ServerBrowserPage.invalidateRefs(tab.page);
        broadcastControl(tab);
      }
    }
  };

  /** Credentials go straight to Chromium; they are never stored or reported in status. */
  const requestAuth = (
    tab: ServerTab,
    requestId: string,
    challenge: { readonly source?: string; readonly origin: string; readonly realm: string },
  ) => {
    const respond = (
      authChallengeResponse:
        | { response: "CancelAuth" }
        | { response: "ProvideCredentials"; username: string; password: string },
    ) =>
      tab.cdp
        .send("Fetch.continueWithAuth", { requestId, authChallengeResponse })
        .then(Function.constVoid);
    // Only one dialog can be answered at a time.
    if (tab.closing || tab.dialog) {
      void respond({ response: "CancelAuth" }).catch(Function.constVoid);
      return;
    }
    tab.dialog = {
      dialogId: NodeCrypto.randomUUID(),
      type: "auth",
      authChallengeId: NodeCrypto.randomUUID(),
      message: `${challenge.source === "Proxy" ? "The proxy " : ""}${challenge.origin} asks you to sign in.${challenge.realm ? ` It says: ${challenge.realm}` : ""}`,
      defaultValue: "",
      accept: (input) =>
        respond({
          response: "ProvideCredentials",
          username: input.username ?? "",
          password: input.password ?? "",
        }),
      dismiss: () => respond({ response: "CancelAuth" }),
    };
    broadcastControl(tab);
    for (const release of tab.authWaiters) release();
  };

  /** A sign-in prompt holds its navigation, so waiting for one ends when the prompt shows. */
  const settleOnAuth = (tab: ServerTab, start: () => Promise<unknown>): Promise<void> => {
    let release = Function.constVoid;
    const challenged = new Promise<void>((resolve) => {
      release = resolve;
      tab.authWaiters.add(resolve);
    });
    return Promise.race([
      start()
        .then(Function.constVoid)
        .finally(() => tab.authWaiters.delete(release)),
      challenged,
    ]);
  };

  /** Chromium holds input until an open dialog is answered, so waiting on it ends at a dialog. */
  const settleOnDialog = (tab: ServerTab, work: Promise<unknown>) =>
    ServerBrowserPage.orDialog(
      tab.page,
      tab.dialog ? Promise.race([work, undefined]) : work,
      Function.constVoid,
    );

  /** A page that is gone may never answer, so waiting on it ends with its tab. */
  const untilEnded = <A>(tab: ServerTab, work: Promise<A>) => {
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    if (tab.ended) resolve();
    else tab.endWaiters.add(resolve);
    return Promise.race([work, ended]).finally(() => tab.endWaiters.delete(resolve));
  };

  // A tab's page starts on about:blank; going back there shows a blank page under the old URL.
  const canGoBack = (history: { currentIndex: number; entries: Array<{ url: string }> } | null) =>
    history !== null &&
    history.currentIndex > 0 &&
    !(history.currentIndex === 1 && history.entries[0]?.url === "about:blank");

  /** Jones: agents can list this once the tab is no longer private, so `isPrivate` news is dropped then. */
  const report = (
    tab: ServerTab,
    navStatus: PreviewNavStatus,
    isPrivate = privacy.isPrivate(tabKey(tab.threadId, tab.tabId)),
  ) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (isPrivate && !privacy.isPrivate(key)) return;
    const epoch = privacy.epoch(key);
    const isCurrent = () => privacy.epoch(key) === epoch && tabs.get(key) === tab;
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    void tab.cdp
      .send("Page.getNavigationHistory")
      .catch(() => null)
      .then((history) => {
        // A status the dead page still had in flight must not replace the crash.
        if (tab.crash) return;
        if (!isCurrent()) return;
        if (
          navStatus._tag === "Success" &&
          (tab.navigationGeneration !== generation || tab.loadError !== loadError)
        )
          return;
        const index = history?.currentIndex ?? 0;
        const count = history?.entries.length ?? 0;
        const input = {
          threadId: tab.threadId,
          tabId: tab.tabId,
          serverControlled: true,
          navStatus,
          canGoBack: canGoBack(history),
          canGoForward: index < count - 1,
        };
        if (NodeUtil.isDeepStrictEqual(tab.lastReport, input)) return;
        tab.lastReport = input;
        runFork(manager.reportStatus(input, isCurrent).pipe(Effect.ignore));
      });
  };

  const reportLoaded = async (tab: ServerTab) => {
    const url = tab.page.url();
    // Chromium's error page loads after `requestfailed` and must not clear LoadFailed.
    if (url === "about:blank" || url.startsWith("chrome-error://")) return;
    // A navigation that starts and fails during the title read leaves the URL unchanged.
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    const key = tabKey(tab.threadId, tab.tabId);
    const stillPrivate = privacy.isPrivate(key) ? privacy.currentSignIn(key) : undefined;
    const title = truncatePreviewTitle(await committedTitle(tab, url).catch(() => ""));
    if (
      (stillPrivate && !stillPrivate()) ||
      tab.navigationGeneration !== generation ||
      tab.loadError !== loadError ||
      tab.loading ||
      tab.page.url() !== url
    )
      return;
    report(tab, {
      _tag: "Success",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title,
    });
    void watchTitle(tab, title);
  };

  // A title change fires no page event, so one watch per document reports the next one. It
  // answers through a binding: a desktop guest stays painted while any command is unanswered.
  const watchTitle = async (tab: ServerTab, title: string) => {
    // Chromium keeps one world per name and document, so a new document gets a new context.
    const world = await tab.cdp
      .send("Page.getFrameTree")
      .then(({ frameTree }) =>
        tab.cdp.send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: TITLE_WORLD,
        }),
      )
      // Without Runtime.enable, a binding reaches only the worlds that exist when it is added.
      .then((world) =>
        tab.cdp
          .send("Runtime.addBinding", { name: TITLE_BINDING, executionContextName: TITLE_WORLD })
          .then(() => world),
      )
      .catch(() => null);
    if (!world) return;
    const watch = { contextId: world.executionContextId, title };
    if (tab.titleWatch?.contextId === watch.contextId && tab.titleWatch.title === title) return;
    tab.titleWatch = watch;
    const watching = await tab.cdp
      .send("Runtime.evaluate", { contextId: watch.contextId, expression: titleChange(title) })
      .then(
        ({ exceptionDetails }) => exceptionDetails === undefined,
        () => false,
      );
    if (!watching && tab.titleWatch === watch) tab.titleWatch = null;
  };

  const titleChanged = async (tab: ServerTab, contextId: number) => {
    if (tab.titleWatch?.contextId !== contextId) return;
    tab.titleWatch = null;
    // A dropped tab's page can still change its title while it unloads.
    if (!tab.closing && !tab.loadError) await reportLoaded(tab);
  };

  const reportLiveTabs = () => {
    const connectionId = hostConnectionId;
    if (connectionId === null) return;
    runFork(
      environment.getEnvironmentId.pipe(
        Effect.flatMap((environmentId) =>
          broker.focusHost({
            clientId: SERVER_HOST_CLIENT_ID,
            environmentId,
            connectionId,
            focused: true,
            liveTabs: [...tabs.values()].map((tab) => ({
              threadId: tab.threadId,
              tabId: tab.tabId,
              visible: tab.viewers.size > 0,
            })),
          }),
        ),
      ),
    );
  };

  // Desktop pages have no Playwright viewport; an isolated world keeps page script
  // from overriding the CSS size. A failed read answers null and keeps the last usable size.
  const readDesktopViewport = async (tab: ServerTab) => {
    const changes = tab.desktopViewportChanges;
    const readSize = async () => {
      const { frameTree } = await tab.cdp.send("Page.getFrameTree");
      const { executionContextId } = await tab.cdp.send("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: "t3-preview-viewport",
      });
      const { result } = await tab.cdp.send("Runtime.evaluate", {
        expression: "({ width: innerWidth, height: innerHeight })",
        contextId: executionContextId,
        returnByValue: true,
      });
      return asRecord(result.value);
    };
    const size = await runPromise(
      // A navigation can destroy the isolated world mid-read.
      Effect.promise(() => readSize().catch(() => null)).pipe(
        Effect.timeoutOption(DESKTOP_VIEWPORT_READ_TIMEOUT),
        Effect.map(Option.getOrNull),
      ),
    );
    const width = size?.width;
    const height = size?.height;
    if (typeof width === "number" && width > 0 && typeof height === "number" && height > 0) {
      tab.desktopViewportMeasuredChanges = changes;
      return (tab.desktopViewport = { width, height });
    }
    tab.desktopViewportStale = true;
    return null;
  };

  // Reads run one at a time, and callers that arrive during a read share the next one.
  const measureDesktopViewport = (tab: ServerTab) =>
    (tab.desktopViewportNext ??= tab.desktopViewportRead.then(() => {
      tab.desktopViewportNext = null;
      tab.desktopViewportStale = false;
      return (tab.desktopViewportRead = readDesktopViewport(tab));
    }));

  /** The size last measured; null while a desktop page's new size is still unread. */
  const currentPageSize = (tab: ServerTab, zoomFactor = tab.zoomFactor): PageSize | null => {
    if (tab.desktop) {
      return tab.desktopViewportMeasuredChanges === tab.desktopViewportChanges
        ? tab.desktopViewport
        : null;
    }
    const size = tab.page.viewportSize();
    return (
      size && {
        width: Math.max(1, Math.round(size.width / zoomFactor)),
        height: Math.max(1, Math.round(size.height / zoomFactor)),
      }
    );
  };

  const layoutSize = async (tab: ServerTab) => {
    // A dialog blocks page script; its close measures again.
    if (tab.desktop) {
      return tab.dialog
        ? tab.desktopViewport
        : ((await measureDesktopViewport(tab)) ?? tab.desktopViewport);
    }
    return currentPageSize(tab);
  };

  // Page resizes and loads mark the size stale; only then does status read the page. One
  // during the read it waits for can leave that answer old, so it reads once more.
  const desktopStatusViewport = async (tab: ServerTab) => {
    const changes = tab.desktopViewportChanges;
    await (tab.desktopViewportStale || tab.dialog ? layoutSize(tab) : tab.desktopViewportRead);
    if (tab.desktopViewportChanges !== changes) await layoutSize(tab);
    return tab.desktopViewport;
  };

  const applyZoom = async (tab: ServerTab, zoomFactor = tab.zoomFactor) => {
    if (tab.desktop) return;
    const layout = currentPageSize(tab, zoomFactor);
    if (!layout) return;
    // Also for a return to 100%: Playwright skips a size it already set, so it would stay zoomed.
    await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: layout.width,
      height: layout.height,
      screenWidth: layout.width,
      screenHeight: layout.height,
      deviceScaleFactor: RENDER_SCALE * zoomFactor,
      mobile: false,
    });
  };

  const broadcastViewport = async (tab: ServerTab) => {
    const size = await layoutSize(tab);
    if (!size || tab.closing) return;
    tab.announcedSize = size;
    for (const viewer of tab.viewers) viewer.push({ _tag: "viewport", ...size });
  };

  const offerViewerSize = (
    tab: ServerTab,
    size: { readonly width: number; readonly height: number } | null,
  ) => {
    runFork(
      desktopChannel.viewerSize(
        { threadId: tab.threadId, tabId: tab.tabId },
        size && { width: size.width, height: size.height },
      ),
    );
  };

  const applySetting = async (tab: ServerTab, setting: PreviewViewportSetting) => {
    tab.setting = setting;

    const latest = [...tab.viewers]
      .map((viewer) => viewer.requestedSize)
      .filter((requested) => requested !== null)
      .sort((left, right) => right.order - left.order)[0];
    if (tab.desktop) {
      tab.desktopSetting = setting;
      offerViewerSize(tab, setting._tag === "fill" ? (latest ?? null) : null);
      return;
    }
    tab.automationViewport = fixedViewportSize(setting) ?? UNATTACHED_FILL_VIEWPORT;
    const size = fixedViewportSize(setting) ?? latest ?? tab.automationViewport;
    await tab.page.setViewportSize({ width: size.width, height: size.height });
    if (tab.zoomFactor !== 1 || contexts.drawsWindowAfterResize?.(tab.page.context()))
      await applyZoom(tab);
    await broadcastViewport(tab);
  };

  // After setup, the tab's control queue serializes agent and manager changes.
  const applyRendering = async (tab: ServerTab, snapshot: PreviewSessionSnapshot) => {
    const colorScheme = snapshot.colorScheme ?? "system";
    if (colorScheme !== tab.colorScheme) {
      await tab.page.emulateMedia({ colorScheme: colorScheme === "system" ? null : colorScheme });
      tab.colorScheme = colorScheme;
    }
    const zoomFactor = snapshot.zoomFactor ?? 1;
    if (zoomFactor !== tab.zoomFactor) {
      await applyZoom(tab, zoomFactor);
      tab.zoomFactor = zoomFactor;
      if (!tab.desktop) await broadcastViewport(tab);
    }
  };

  const sessionOpen = (tab: ServerTab) => !closedSessions.has(tabKey(tab.threadId, tab.tabId));

  // Closing the session makes the desktop destroy its webview, which drops an unload still in
  // progress, and `runBeforeUnload` resolves before it runs. So wait for the page's `pagehide`.
  // A CDP binding, not `exposeFunction`: Playwright creates that one's disposable under the page,
  // and when the desktop destroys the webview first, the orphaned create throws uncaught.
  const unloadDesktopPage = async ({ page, cdp }: ServerTab) => {
    const unloaded = Promise.withResolvers<void>();
    const timeout = setTimeout(unloaded.resolve, PAGE_CLOSE_GRACE_MS);
    const binding = `__t3PreviewUnloaded${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const onBinding = ({ name }: { name: string }) => {
      if (name === binding) unloaded.resolve();
    };
    cdp.on("Runtime.bindingCalled", onBinding);
    // A page that closes first takes its `pagehide` report with it.
    page.once("close", () => unloaded.resolve());
    void (async () => {
      await cdp.send("Runtime.addBinding", { name: binding });
      const { exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `addEventListener("pagehide", () => ${binding}(""))`,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      await page.close({ runBeforeUnload: true });
    })().catch(unloaded.resolve);
    await unloaded.promise;
    clearTimeout(timeout);
    cdp.off("Runtime.bindingCalled", onBinding);
  };

  const unloadingTabs = new WeakMap<ServerTab, Promise<void>>();
  yield* manager.registerBeforeClose((snapshots) =>
    Effect.suspend(() =>
      Effect.forEach(
        snapshots.map((snapshot) => {
          const key = tabKey(snapshot.threadId, snapshot.tabId);
          const tab = tabs.get(key);
          if (!tab) {
            const opening = pendingTabs.get(key);
            if (!opening) return;
            closedPendingTabs.add(key);
            if (!opening.promise) return;
            const settled = Promise.withResolvers<void>();
            const timeout = setTimeout(settled.resolve, PAGE_CLOSE_GRACE_MS);
            void opening.promise.finally(settled.resolve).catch(Function.constVoid);
            return settled.promise.finally(() => clearTimeout(timeout));
          }
          void tab.control.close().catch(Function.constVoid);
          if (!tab.desktop || tab.dialog !== null) return;
          const pending = unloadingTabs.get(tab);
          if (pending) return pending;
          tab.closing = true;
          const unloading = unloadDesktopPage(tab);
          unloadingTabs.set(tab, unloading);
          return unloading;
        }),
        (closing) => (closing === undefined ? Effect.void : Effect.promise(() => closing)),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  );

  const dropTab = (tab: ServerTab, closeSession: boolean, reopening = false) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    tabs.delete(key);
    tab.closing = true;
    tab.onViewerActive?.();
    clearAbortedNavigation(tab);
    // A desktop page outlives the connection unless its session closed with it.
    const end = (tab.ended =
      (tab.desktop || reopening) && !closeSession && sessionOpen(tab) ? "reconnect" : "gone");
    if (end === "gone" && !reopening) {
      const unexpected = !tab.desktop && tab.control.isOpen && tab.page.isClosed();
      goneTabs.remember(key, tab.control.agentId, unexpected ? tab.page.context().browser() : null);
    }
    for (const viewer of tab.viewers) viewer.push({ _tag: end });
    for (const release of tab.endWaiters) release();
    void tab.control.close().catch(Function.constVoid);
    if (tab.desktop) void tab.desktop.close().catch(Function.constVoid);
    else {
      const page = tab.page;
      // `runBeforeUnload` returns before the page closes, so closing an isolated context
      // must wait for it. A pending dialog would block `beforeunload` from running at all.
      const closed = page.isClosed()
        ? Promise.resolve()
        : new Promise<void>((resolve) => page.once("close", () => resolve()));
      // A renderer that never finishes unloading would outlive its tab, so force it closed.
      const forceClose = setTimeout(
        () => void page.close().catch(Function.constVoid),
        PAGE_CLOSE_GRACE_MS,
      );
      void closed.then(() => clearTimeout(forceClose));
      void page
        // A crashed page never answers `beforeunload`, so that close would not finish.
        .close({ runBeforeUnload: tab.dialog === null && tab.crash === undefined })
        .catch(() => page.close())
        .catch(Function.constVoid);
      if (tab.releaseContext) void closed.then(tab.releaseContext).catch(Function.constVoid);
    }
    void tab.recording?.encoder.close().catch(Function.constVoid);
    void NodeFSP.rm(downloadDir(tab), { recursive: true, force: true }).catch(Function.constVoid);
    reportLiveTabs();
    if (closeSession) {
      runFork(manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore));
    }
  };

  const desktopRenders = (snapshot: PreviewSessionSnapshot) =>
    desktopChannel.available && !snapshot.headless && !snapshot.privateSignIn
      ? runPromise(
          Effect.gen(function* () {
            const key = { threadId: snapshot.threadId, tabId: snapshot.tabId };
            // A reloaded desktop mounts a thread's tabs again only once an event for it arrives,
            // and a renderer still reloading misses events, so repeat it until the wait ends.
            if (!(yield* desktopChannel.isAttached(key))) {
              yield* manager
                .announce({ threadId: ThreadId.make(key.threadId), tabId: key.tabId })
                .pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);
            }
            return yield* desktopChannel.awaitAttached(key, DESKTOP_ATTACH_TIMEOUT);
          }).pipe(Effect.scoped),
        )
      : Promise.resolve(false);

  const connectDesktop = async (snapshot: PreviewSessionSnapshot) => {
    const scope = await runPromise(Scope.make());
    try {
      const endpoint = await runPromise(
        desktopChannel
          .endpoint({ threadId: snapshot.threadId, tabId: snapshot.tabId })
          .pipe(Scope.provide(scope)),
      );
      const connected = await contexts.connectDesktopPage(endpoint);
      return {
        page: connected.page,
        close: async () => {
          await connected.browser.close().catch(Function.constVoid);
          await runPromise(Scope.close(scope, Exit.void));
        },
      };
    } catch (cause) {
      await runPromise(Scope.close(scope, Exit.void));
      throw cause;
    }
  };

  interface SetupDeadline {
    readonly start: () => void;
    readonly stalled: Promise<never>;
    readonly abandon: boolean;
  }

  const createTab = async (
    snapshot: PreviewSessionSnapshot,
    crashRetry?: ServerTab["crashRetry"],
    deadline?: SetupDeadline,
  ): Promise<ServerTab> => {
    const opened: Array<() => Promise<void>> = [];
    try {
      return await setUpTab(snapshot, opened, crashRetry, deadline);
    } catch (cause) {
      // An unpublished tab is in no list, so nothing else would ever close it.
      for (const close of opened.reverse()) await close().catch(Function.constVoid);
      throw cause;
    }
  };

  const setUpTab = async (
    snapshot: PreviewSessionSnapshot,
    opened: Array<() => Promise<void>>,
    crashRetry: ServerTab["crashRetry"],
    deadline: SetupDeadline | undefined,
  ): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    if (snapshot.openerTabId !== undefined)
      privacy.openedFrom(key, tabKey(snapshot.threadId, snapshot.openerTabId), snapshot);
    const adopted = adoptedPages.get(key);
    adoptedPages.delete(key);
    const desktop =
      adopted === undefined && (await desktopRenders(snapshot))
        ? await connectDesktop(snapshot)
        : null;
    if (desktop) opened.push(desktop.close);
    if (desktop) deadline?.start();
    const answered = <A>(step: Promise<A>) =>
      deadline?.abandon ? Promise.race([step, deadline.stalled]) : step;
    // Attaching over CDP emulates a light scheme; a tab on System follows the desktop's.
    if (desktop) await answered(desktop.page.emulateMedia({ colorScheme: null }));
    // Otherwise a desktop that attaches late, or has no channel to draw it, shows its own page.
    if (!desktop) {
      await runPromise(
        manager
          .markHeadless({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
          .pipe(Effect.ignore),
      );
    }
    const isolated =
      adopted === undefined &&
      desktop === null &&
      ((snapshot.automationOwner !== undefined && snapshot.profileId === undefined) ||
        snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID);
    const context =
      adopted?.page.context() ??
      desktop?.page.context() ??
      (await contexts.contextFor(
        snapshot.profileId ?? "default",
        // A surviving popup can still own the original context after a crash.
        isolated ? (crashRetry === undefined ? key : NodeCrypto.randomUUID()) : undefined,
      ));
    const isolatedContext =
      adopted?.isolatedContext ??
      (isolated ? new IsolatedContext(() => context.close()) : undefined);
    const releaseContext = adopted?.releaseContext ?? isolatedContext?.retain();
    if (releaseContext) opened.push(releaseContext);
    const engine: PreviewTabEngineInfo = desktop
      ? { kind: "built-in", label: "Desktop browser" }
      : (contexts.engineInfo?.(context) ?? {
          kind: "built-in",
          label: contexts.engineLabel?.(context) ?? "Built-in browser",
        });
    const storeClass = desktop ? ("desktop" as const) : engine.kind;
    const profileName =
      findBrowserProfile(
        reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES,
        snapshot.profileId ??
          (isolatedContext ? INCOGNITO_BROWSER_PROFILE_ID : DEFAULT_BROWSER_PROFILE_ID),
      )?.name ??
      snapshot.profileId ??
      "Default";
    await runPromise(
      manager
        .markHeadless({
          threadId: ThreadId.make(snapshot.threadId),
          tabId: snapshot.tabId,
          desktop: desktop !== null,
          engineLabel: engine.label,
          engine,
          storeClass,
          profileName,
        })
        .pipe(Effect.ignore),
    );
    if (adopted?.page.isClosed()) throw new Error("The popup closed before it opened.");
    const page = adopted?.page ?? desktop?.page ?? (await context.newPage());
    if (!desktop) opened.push(() => page.close());
    if (!desktop) await contextsProvider.grantPreviewPermissions(context, page);
    const cdp = await answered(context.newCDPSession(page));
    // Tried on Linux only. A page that does not draw again after a stop is lost to everyone.
    const setPainting = desktop || host.platform !== "linux" ? undefined : await pagePainting(page);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const control = new SessionControl(
      snapshot.automationOwner ?? null,
      () => ServerBrowserPage.invalidateRefs(page),
      (run, agent, leavesPage) =>
        agent
          ? privacy.guard(key, () => whilePainting(tab, run, true, leavesPage))
          : whilePainting(tab, run, false, leavesPage),
    );
    let pendingFileChooserOffer = Promise.resolve();
    const tab: ServerTab = {
      submission: new SubmissionSettle(),
      droppedInputs: 0,
      engine,
      storeClass,
      profileName,
      automationViewport:
        fixedViewportSize(snapshot.viewport ?? FILL_PREVIEW_VIEWPORT) ?? UNATTACHED_FILL_VIEWPORT,
      threadId: ThreadId.make(snapshot.threadId),
      tabId: snapshot.tabId,
      page,
      cdp,
      frameSessions: new Map(),
      copyReads: Promise.resolve(),
      copyKeyedUntil: 0,
      createdAt: Date.now(),
      usedAt: Date.now(),
      actedAt: Date.now(),
      viewers: new Set(),
      onViewerActive: null,
      consoleEntries: [],
      networkEntries: [],
      earlierRequests: [],
      actionTimeline: [],
      control,
      agentOperating: false,
      fileChooserIntercepted: false,
      onFileChooser: (chooser) => {
        pendingFileChooserOffer = pendingFileChooserOffer
          .then(() => offerFileChooser(tab, chooser))
          .catch(Function.constVoid);
      },
      isolatedContext,
      releaseContext,
      desktop: desktop === null ? null : { close: desktop.close },
      desktopMissed:
        adopted?.desktopMissed ??
        (desktopChannel.available && desktop === null && !signInCopies.has(key)),
      profileId: snapshot.profileId,
      openerTabId: adopted?.openerTabId ?? snapshot.openerTabId,
      downloads: [],
      unfinishedDownloads: new UnfinishedDownloads(),
      fileChooser: null,
      dialog: null,
      authWaiters: new Set(),
      setting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      desktopSetting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      colorScheme: "system",
      zoomFactor: 1,
      announcedSize: null,
      desktopViewport: null,
      desktopViewportRead: Promise.resolve(null),
      desktopViewportNext: null,
      desktopViewportStale: true,
      desktopViewportChanges: 0,
      desktopViewportMeasuredChanges: -1,
      desktopResize: Promise.withResolvers<void>(),
      desktopResizeUndrawn: false,
      loading: false,
      privateNavigation: watchPrivateNavigation(
        cdp,
        (await answered(cdp.send("Page.getFrameTree"))).frameTree.frame.id,
      ),
      openingPopups: 0,
      loadError: undefined,
      // The page a crash left behind is blank; the session still names what crashed.
      crash:
        !desktop && !adopted && snapshot.navStatus._tag === "LoadFailed"
          ? {
              url: snapshot.navStatus.url,
              code: snapshot.navStatus.code,
              description: snapshot.navStatus.description,
            }
          : undefined,
      crashRetry,
      closing: false,
      ended: null,
      endWaiters: new Set(),
      recording: null,
      pendingRecordingStarts: 0,
      recordingStart: null,
      initialNavigation: null,
      pendingInitialRequestUrl: null,
      navigationGeneration: 0,
      stoppedGeneration: null,
      titleWatch: null,
      lastReport: null,
      abortedNavigation: null,
      captureLock: Promise.resolve(),
      capturing: 0,
      setPainting,
      painting: true,
      neededAt: Date.now(),
      working: 0,
      caughtUp: Promise.resolve(),
    };
    if (!desktop)
      cdp.on("Fetch.authRequired", (event) =>
        requestAuth(tab, event.requestId, event.authChallenge),
      );
    // Desktop tabs keep the desktop shell's own handling of HTTP auth.
    await answered(installPdfDocumentNavigation(cdp, { handleAuthRequests: !desktop }));
    // The desktop's page is already a normal browser. A popup's first request
    // precedes this override, so its Sec-CH-UA brands still name HeadlessChrome.
    if (!desktop) await contextsProvider.presentAsChrome(cdp, host);
    if (!desktop) await recordCopies(cdp);
    cdp.on("Runtime.bindingCalled", ({ name, executionContextId }) => {
      if (name === TITLE_BINDING) return titleChanged(tab, executionContextId);
    });
    if (!desktop) {
      await contexts.onFirstPaint?.(context, cdp, () => {
        for (const viewer of tab.viewers) void viewer.resume();
        if (!tab.recording) return;
        void setRecordingScreencast(tab, tab.recording, true);
        void setRecordingScreencast(tab, tab.recording, false);
      });
      await page.setViewportSize(tab.automationViewport);
      if (contexts.drawsWindowAfterResize?.(context)) await applyZoom(tab);
    }
    await answered(applyRendering(tab, snapshot));
    if (desktop) {
      // The desktop resizes and zooms its webview itself; viewers map input with the new size.
      const remeasure = () => {
        tab.desktopViewportStale = true;
        tab.desktopViewportChanges += 1;
        if (tab.viewers.size > 0) return broadcastViewport(tab).catch(Function.constVoid);
        // Recording frames scale the cursor by this width, so keep it current mid-recording.
        if (tab.recording) return layoutSize(tab).catch(Function.constVoid);
      };
      cdp.on("Page.frameResized", () => {
        const drawn = tab.desktopResize;
        tab.desktopResize = Promise.withResolvers();
        drawn.resolve();
        return remeasure();
      });
      // A read a navigation broke has a fresh page to measure.
      cdp.on("Page.loadEventFired", remeasure);
      // Closing a dialog resizes nothing, and the host can close it without us.
      cdp.on("Page.javascriptDialogClosed", () => {
        const shown = tab.dialog !== null;
        tab.dialog = null;
        // A viewer keeps showing the dialog until it hears the dialog is gone.
        if (shown) broadcastControl(tab);
        return remeasure();
      });
      await answered(cdp.send("Page.enable"));
    }
    const recordConsole = (message: ConsoleMessage) =>
      !privacy.isPrivate(key) &&
      pushBounded(tab.consoleEntries, {
        level: message.type(),
        text: ServerBrowserPage.consoleText(message).slice(0, 2_000),
        timestamp: new Date(message.timestamp()).toISOString(),
      });
    const recordPageError = (error: Error) =>
      !privacy.isPrivate(key) &&
      pushBounded(tab.consoleEntries, {
        level: "error",
        text: `Uncaught ${String(error)}`.slice(0, 2_000),
        timestamp: new Date().toISOString(),
        source: "exception",
      });
    // Desktop pages and popups log before the server listens. Playwright keeps those messages;
    // listening as soon as each list arrives neither misses nor repeats one.
    if ((desktop || adopted) && privacy.mayReadHistory(key))
      for (const message of await answered(page.consoleMessages({ filter: "all" })))
        if (privacy.mayReadHistory(key)) recordConsole(message);
    page.on("console", recordConsole);
    // Playwright reports what a page throws and never catches here, not as a console message.
    if ((desktop || adopted) && privacy.mayReadHistory(key))
      for (const error of await answered(page.pageErrors({ filter: "all" })))
        if (privacy.mayReadHistory(key)) recordPageError(error);
    page.on("pageerror", recordPageError);
    // Playwright's `request.frame()` throws for a request issued before its frame exists, and a
    // throw from a page listener is uncaught, so such a request is not a main-frame navigation.
    const isMainFrameNavigation = (request: {
      isNavigationRequest(): boolean;
      frame(): unknown;
    }) => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    // Chromium aborts an app link's request and keeps the page, so it is no navigation.
    const isMainNavigation = (request: {
      isNavigationRequest(): boolean;
      url(): string;
      frame(): unknown;
    }) => appLinkUrl(request.url()) === null && isMainFrameNavigation(request);
    const navigationGenerations = new WeakMap<object, number>();
    page.on("request", (request) => {
      privacy.started(key, request, request.redirectedFrom?.());
      tab.submission.started(request, request.method?.() ?? "GET");
      if (appLinkUrl(request.url()) !== null && isMainFrameNavigation(request)) {
        // A redirect into an app link ends the navigation that led there.
        const redirectedFrom = request.redirectedFrom();
        const generation = redirectedFrom && navigationGenerations.get(redirectedFrom);
        if (generation && privacy.expired(key, request)) {
          if (tab.navigationGeneration === generation) tab.loading = false;
          return;
        }
        if (generation)
          settleAbortedNavigation(
            tab,
            generation,
            request.url(),
            undefined,
            privacy.hides(key, request),
          );
        return;
      }
      if (!isMainNavigation(request)) return;
      // Playwright can deliver the first request after Stop has already settled its navigation.
      const stoppedInitialRequest =
        request.url() === tab.pendingInitialRequestUrl &&
        tab.stoppedGeneration === tab.navigationGeneration;
      tab.pendingInitialRequestUrl = null;
      navigationGenerations.set(request, ++tab.navigationGeneration);
      clearAbortedNavigation(tab);
      // A new navigation abandons a pending sign-in; release its paused request.
      if (tab.dialog?.type === "auth") {
        void tab.dialog.dismiss().catch(Function.constVoid);
        tab.dialog = null;
        broadcastControl(tab);
      }
      tab.loading = true;
      tab.loadError = undefined;
      tab.crash = undefined;
      tab.crashRetry = undefined;
      if (stoppedInitialRequest) {
        tab.stoppedGeneration = tab.navigationGeneration;
        settleStoppedNavigation(tab, tab.navigationGeneration);
        return;
      }
      if (privacy.expired(key, request)) return;
      report(tab, {
        _tag: "Loading",
        url: ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048),
        title: "",
      });
    });
    page.on("load", () => {
      tab.pendingInitialRequestUrl = null;
      tab.loading = false;
      void reportLoaded(tab);
    });
    // frameNavigated is cross-document only; a select's handle dies with its document.
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (!frame.parentId) for (const viewer of tab.viewers) withdrawSelectMenu(viewer);
    });
    page.on("framenavigated", (frame) => {
      const open = tab.fileChooser;
      if (open) {
        void isFileChooserCurrent(open.chooser).then((current) => {
          if (!current && tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
        });
      }
      // Same-document navigations (SPA routes) fire no load event.
      if (frame === page.mainFrame() && !tab.loading) {
        tab.navigationGeneration++;
        void reportLoaded(tab);
      }
      if (!desktop) void recordFrameCopies(tab, frame);
    });
    // An adopted popup's frames may have loaded before the tab listened.
    if (adopted) for (const frame of page.frames()) void recordFrameCopies(tab, frame);
    page.on("requestfinished", (request) => tab.submission.finished(request));
    page.on("requestfailed", (request) => {
      tab.submission.finished(request, true);
      const errorText = request.failure()?.errorText ?? "";
      if (!privacy.hides(key, request))
        pushBounded(tab.networkEntries, {
          url: ServerBrowserPage.withoutDataPayload(request.url()),
          method: request.method(),
          status: null,
          failed: true,
          errorText,
          timestamp: new Date().toISOString(),
        });
      if (!isMainNavigation(request)) return;
      // Newer navigations own status; untracked initial popup requests yield to any tracked navigation.
      const generation = navigationGenerations.get(request) ?? 0;
      if (generation !== tab.navigationGeneration) return;
      // An aborted navigation is usually a download; its `download` event settles the status.
      if (errorText.includes("ERR_ABORTED")) {
        if (tab.stoppedGeneration === generation) {
          settleStoppedNavigation(tab, generation);
          return;
        }
        const url = request.url();
        const navigationGeneration = tab.navigationGeneration;
        clearAbortedNavigation(tab);
        tab.abortedNavigation = {
          url,
          request,
          generation: navigationGeneration,
          timer: setTimeout(() => {
            if (tab.abortedNavigation?.generation !== navigationGeneration) return;
            tab.abortedNavigation = null;
            if (privacy.expired(key, request)) tab.loading = false;
            else if (!tab.closing)
              settleAbortedNavigation(
                tab,
                navigationGeneration,
                url,
                undefined,
                privacy.hides(key, request),
              );
          }, ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS),
        };
        return;
      }
      tab.loading = false;
      // Keep detailed private failures out of long-lived diagnostic state, including
      // redirects whose requestfailed arrives after release or a different claim.
      const error = {
        url: ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048),
        ...ServerBrowserPage.parseNetError(errorText),
      };
      tab.loadError = privacy.hides(key, request)
        ? { url: "about:blank", code: -2, description: "Page failed to load" }
        : error;
      report(tab, {
        _tag: "LoadFailed",
        title: "",
        ...(privacy.expired(key, request) ? tab.loadError : error),
      });
    });
    page.on("response", (response) => {
      if (privacy.hides(key, response.request())) return;
      pushBounded(tab.networkEntries, {
        url: ServerBrowserPage.withoutDataPayload(response.url()),
        method: response.request().method(),
        status: response.status(),
        failed: false,
        timestamp: new Date().toISOString(),
      });
    });
    page.on("dialog", (dialog) => {
      // Closing is already decided, so an unsaved-changes guard must not keep the page open.
      if (tab.closing && dialog.type() === "beforeunload") {
        void dialog.accept().catch(Function.constVoid);
        return;
      }
      if (tab.dialog?.type === "auth") void tab.dialog.dismiss().catch(Function.constVoid);
      tab.dialog = {
        dialogId: NodeCrypto.randomUUID(),
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        accept: (input) => dialog.accept(input.promptText),
        dismiss: () => dialog.dismiss(),
      };
      broadcastControl(tab);
    });
    page.on("download", (download) => void saveDownload(tab, download));
    updateFileChooserInterception(tab);
    // Popups become tabs and keep `window.opener`, so sign-in popups can report back.
    page.on("popup", (popup) => {
      tab.openingPopups++;
      void adoptPopup(tab, popup).finally(() => tab.openingPopups--);
    });
    if (closedPendingTabs.delete(key)) {
      if (desktop) {
        tab.closing = true;
        await unloadDesktopPage(tab).catch(Function.constVoid);
      }
      await control.close().catch(Function.constVoid);
      throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
    }
    page.on("close", () => dropTab(tab, true));
    page.on("crash", () => reopenCrashedTab(tab));
    tabs.set(key, tab);
    reportLiveTabs();
    // Desktop pages and popups navigate on their own and can finish loading before these listeners attach.
    if (desktop || adopted) {
      // A page that never finishes loading fires no load event, so report what already committed.
      void reportLoaded(tab);
      void page.waitForLoadState("load").then(() => reportLoaded(tab), Function.constVoid);
    }
    // Existing desktop and popup PDFs can start loading before interception attaches.
    if (
      snapshot.navStatus._tag === "Loading" &&
      ((!adopted && !desktop) || isPdfAssetUrl(snapshot.navStatus.url))
    ) {
      tab.loading = true;
      const initialUrl = URL.parse(snapshot.navStatus.url);
      if (initialUrl) initialUrl.hash = "";
      tab.pendingInitialRequestUrl = initialUrl?.href ?? null;
      const options = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
      const url = snapshot.navStatus.url;
      tab.initialNavigation = settleOnAuth(tab, () =>
        ((desktop || adopted) && page.url() === url
          ? page.reload(options)
          : page.goto(url, options)
        ).catch((cause: unknown) => {
          throw ServerBrowserPage.toOperationError(cause, NAVIGATION_TIMEOUT_MS);
        }),
      );

      if (tab.control.agentId !== null) tab.control.track(tab.initialNavigation);
      else void tab.initialNavigation.catch(Function.constVoid);
    }
    return tab;
  };

  const downloadsRoot = NodePath.join(config.stateDir, "server-browser", "downloads");
  // Saved downloads are indexed in memory, so an earlier run's files can never be opened again.
  yield* Effect.tryPromise({
    try: () => NodeFSP.rm(downloadsRoot, { recursive: true, force: true }),
    catch: (cause) => new ServerBrowserDownloadsCleanupError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("server preview could not clear earlier downloads", { cause }),
    ),
  );
  // Tab ids are opaque server strings; hashing keeps them out of the path.
  const downloadDir = (tab: ServerTab) =>
    NodePath.join(
      downloadsRoot,
      NodeCrypto.createHash("sha256").update(tabKey(tab.threadId, tab.tabId)).digest("hex"),
    );

  const clearAbortedNavigation = (tab: ServerTab) => {
    if (tab.abortedNavigation !== null) clearTimeout(tab.abortedNavigation.timer);
    tab.abortedNavigation = null;
  };

  const settleStoppedNavigation = (tab: ServerTab, generation: number) => {
    if (tab.navigationGeneration !== generation || !tab.loading) return;
    clearAbortedNavigation(tab);
    tab.loading = false;
    if (tab.page.url() === "about:blank") report(tab, { _tag: "Idle" });
    else void reportLoaded(tab);
  };

  const settleAbortedNavigation = (
    tab: ServerTab,
    generation: number,
    url: string,
    offered: { readonly id: string; readonly fileName: string } | undefined,
    isPrivate: boolean,
  ) => {
    if (tab.navigationGeneration !== generation) return;
    tab.loading = false;
    if (tab.page.url() !== "about:blank") {
      void reportLoaded(tab);
      return;
    }
    const failed = {
      _tag: "LoadFailed",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title: "",
      code: -3,
      description: "ERR_ABORTED",
      ...(offered === undefined ? {} : { download: offered }),
    } as const;
    report(tab, failed, isPrivate);
  };

  const saveDownload = async (tab: ServerTab, download: Download) => {
    const id = NodeCrypto.randomUUID();
    const key = tabKey(tab.threadId, tab.tabId);
    const wasPrivate = privacy.watch(key);
    const owner = privacy.owner(key);
    const stillPrivate = owner === undefined ? undefined : privacy.currentSignIn(key);
    // Clients and asset previews pick a viewer from the path's extension.
    const extension = NodePath.extname(download.suggestedFilename()).toLowerCase();
    const path = NodePath.join(
      downloadDir(tab),
      /^\.[a-z0-9]{1,10}$/.test(extension) ? `${id}${extension}` : id,
    );
    const aborted = download.url() === tab.abortedNavigation?.url ? tab.abortedNavigation : null;
    const navigation = aborted?.generation ?? null;
    if (aborted) {
      clearAbortedNavigation(tab);
      if (privacy.expired(key, aborted.request)) {
        tab.loading = false;
        await download.delete().catch(Function.constVoid);
        return;
      }
    }
    let offered: { readonly id: string; readonly fileName: string } | undefined;
    const described = {
      id,
      fileName: download.suggestedFilename().slice(0, 255) || "download",
      url: ServerBrowserPage.withoutDataPayload(download.url()).slice(0, 2048),
    };
    tab.unfinishedDownloads.start(described, wasPrivate);
    try {
      const failure = await download.failure();
      if (failure) {
        tab.unfinishedDownloads.fail(id, failure);
        return;
      }
      await NodeFSP.mkdir(downloadDir(tab), { recursive: true, mode: 0o700 });
      // mkdir leaves the mode of a folder that already exists, such as one an older build made.
      await NodeFSP.chmod(downloadDir(tab), 0o700);
      await download.saveAs(path);
      // saveAs copies with the process umask; a download should stay readable by its owner only.
      await NodeFSP.chmod(path, 0o600);
      const { size } = await NodeFSP.stat(path);
      if (tab.closing || size > DOWNLOAD_MAX_BYTES) {
        await NodeFSP.rm(path, { force: true });
        tab.unfinishedDownloads.fail(id, "larger than the 1 GiB limit");
        return;
      }
      const saved: ServerDownload = {
        ...described,
        path,
        sizeBytes: size,
        completedAt: new Date().toISOString(),
        private: wasPrivate(),
        ...(typeof owner === "string" ? { privateOwner: owner } : {}),
      };
      tab.downloads.push(saved);
      tab.unfinishedDownloads.complete(id);
      for (const evicted of tab.downloads.splice(0, tab.downloads.length - DOWNLOAD_LIMIT)) {
        await NodeFSP.rm(evicted.path, { force: true }).catch(Function.constVoid);
      }
      if (saved.private && (!stillPrivate?.() || owner !== privacy.owner(key))) return;
      offered = { id, fileName: saved.fileName };
      const shownInTab =
        navigation === tab.navigationGeneration && tab.page.url() === "about:blank";
      if (shownInTab) return;
      const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
      controller?.push({
        _tag: "download",
        id,
        fileName: saved.fileName,
        sizeBytes: saved.sizeBytes,
      });
    } catch {
      await NodeFSP.rm(path, { force: true }).catch(Function.constVoid);
      tab.unfinishedDownloads.fail(id, "the server could not store the file");
      runFork(Effect.logWarning("server preview download failed"));
    } finally {
      if (navigation !== null && !tab.closing) {
        if (!wasPrivate() || stillPrivate?.())
          settleAbortedNavigation(tab, navigation, download.url(), offered, wasPrivate());
        else tab.loading = false;
      }
      // saveAs copies the artifact; cached profile contexts otherwise retain the original.
      await download.delete().catch(Function.constVoid);
    }
  };

  const fileChooserMessage = (tab: ServerTab): ServerBrowserViewerOutput | null =>
    tab.fileChooser
      ? {
          _tag: "fileChooser",
          id: tab.fileChooser.id,
          multiple: tab.fileChooser.chooser.isMultiple(),
          accept: tab.fileChooser.accept,
        }
      : null;

  // Not isConnected: upload helpers often click an input never added to the page. The handle's
  // context is destroyed with its document, so a replaced document rejects.
  const isFileChooserCurrent = (chooser: FileChooser) =>
    chooser
      .element()
      .evaluate(
        (element) =>
          element.ownerDocument === (globalThis as unknown as { document: unknown }).document,
      )
      .catch(() => false);

  const offerFileChooser = async (tab: ServerTab, chooser: FileChooser) => {
    const previous = tab.fileChooser;
    const accept =
      (await chooser
        .element()
        .getAttribute("accept")
        .catch(() => null)) ?? "";
    if (!(await isFileChooserCurrent(chooser))) return;
    if (previous) closeFileChooser(tab);
    tab.fileChooser = {
      id: NodeCrypto.randomUUID(),
      chooser,
      accept: accept.slice(0, 1024),
      offeredTo: null,
    };
    pushFileChooser(tab);
  };

  const pushFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
    if (!open || !controller) return;
    if (open.offeredTo !== controller.id) {
      tab.fileChooser = { ...open, id: NodeCrypto.randomUUID(), offeredTo: controller.id };
      if (open.offeredTo !== null)
        for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
    }
    const message = fileChooserMessage(tab);
    if (message) controller.push(message);
  };

  const closeFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    if (!open) return;
    tab.fileChooser = null;
    for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
  };

  const setChooserFiles = async (
    input: Parameters<ServerBrowser["Service"]["answerFileChooser"]>[0],
  ) => {
    const tab = tabs.get(tabKey(input.threadId, input.tabId));
    const open = tab?.fileChooser;
    if (
      !tab ||
      !privacy.mayView(tabKey(input.threadId, input.tabId), input.viewerSessionId ?? "") ||
      !open ||
      open.id !== input.chooserId ||
      open.offeredTo === null ||
      open.offeredTo !== tab.control.controller
    )
      return false;
    if (input.files.length > 0) {
      await open.chooser.setFiles(
        open.chooser.isMultiple() ? [...input.files] : input.files.slice(0, 1),
      );
    }
    if (tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
    return true;
  };
  const uploadFiles = async (tab: ServerTab, input: PreviewAutomationUploadInput) => {
    const relative = input.paths.find((path) => !NodePath.isAbsolute(path));
    if (relative !== undefined)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Upload paths must be absolute: ${relative}`,
      });
    if (await ServerBrowserPage.setInputFiles(tab.page, input)) return undefined;
    const open = tab.fileChooser;
    if (!open)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          "No file picker is open. Click the page's upload control first, or pass the file input's locator.",
      });
    if (input.paths.length > 1 && !open.chooser.isMultiple())
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "This file picker accepts one file.",
      });
    if (input.paths.length > 0)
      await open.chooser.setFiles([...input.paths], {
        timeout: input.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
      });
    if (tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
    return undefined;
  };

  const answerFileChooser: ServerBrowser["Service"]["answerFileChooser"] = (input) =>
    Effect.promise(() => setChooserFiles(input).catch(() => false));

  const openDownload: ServerBrowser["Service"]["openDownload"] = (input) =>
    Effect.sync(() => {
      if (!privacy.mayView(tabKey(input.threadId, input.tabId), input.viewerSessionId ?? ""))
        return Option.none();
      const download = tabs
        .get(tabKey(input.threadId, input.tabId))
        ?.downloads.find((candidate) => candidate.id === input.downloadId);
      return download === undefined ||
        (download.private && download.privateOwner !== (input.viewerSessionId ?? ""))
        ? Option.none()
        : Option.some({ path: download.path, fileName: download.fileName });
    });

  const recordCopies = async (cdp: CDPSession) => {
    // Scripts for new documents run only while this session's Page domain is on.
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: CLIPBOARD_SCRIPT,
      worldName: CLIPBOARD_WORLD,
      runImmediately: true,
    });
  };

  /** Out-of-process frames need their own copy-recording session until target closure. */
  const recordFrameCopies = async (tab: ServerTab, frame: Frame) => {
    if (frame === tab.page.mainFrame() || tab.frameSessions.has(frame)) return;

    const cdp = await tab.page
      .context()
      .newCDPSession(frame)
      .catch(() => null);
    if (!cdp) return;
    if (tab.frameSessions.has(frame) || frame.isDetached()) {
      await cdp.detach().catch(Function.constVoid);
      return;
    }
    tab.frameSessions.set(frame, cdp);
    cdp.on("close", () => {
      if (tab.frameSessions.get(frame) !== cdp) return;
      tab.frameSessions.delete(frame);

      if (!frame.isDetached()) void recordFrameCopies(tab, frame);
    });
    await recordCopies(cdp).catch(Function.constVoid);
  };

  const takeSessionCopies = async (cdp: CDPSession, since: number, until: number) => {
    const tree = await cdp.send("Page.getFrameTree").catch(() => null);
    if (!tree) return [];
    const frameIds = (node: typeof tree.frameTree): Array<string> => [
      node.frame.id,
      ...(node.childFrames ?? []).flatMap(frameIds),
    ];
    return Promise.all(
      frameIds(tree.frameTree).map((frameId) =>
        cdp
          .send("Page.createIsolatedWorld", { frameId, worldName: CLIPBOARD_WORLD })
          .then(({ executionContextId }) =>
            cdp.send("Runtime.evaluate", {
              contextId: executionContextId,
              expression: `globalThis.takeCopy?.(${since}, ${until})`,
              returnByValue: true,
            }),
          )
          .then(
            ({ result }) => (typeof result.value === "string" ? result.value : ""),
            () => "",
          ),
      ),
    );
  };

  const takeCopiedText = async (tab: ServerTab, since: number, until: number) => {
    const copies = await Promise.all(
      [tab.cdp, ...tab.frameSessions.values()].map((cdp) => takeSessionCopies(cdp, since, until)),
    );
    return copies.flat().find((text) => text.length > 0);
  };

  const adoptPopup = async (opener: ServerTab, popup: Page) => {
    if (opener.closing) {
      await popup.close().catch(Function.constVoid);
      return;
    }
    const isolatedContext = opener.isolatedContext;
    const releaseContext = isolatedContext?.retain();
    const url = popup.url();
    const privateFamily = privacy.popupFrom(tabKey(opener.threadId, opener.tabId));

    const controller = [...opener.viewers].find(
      (viewer) => viewer.id === opener.control.controller,
    );
    // Jones: a popup shows wherever its opener does, so a person can finish a sign-in it opens.
    const openerShown =
      opener.control.agentId !== null &&
      (isVisible(opener) ||
        (await runPromise(manager.list({ threadId: opener.threadId }))).sessions.some(
          (session) => session.tabId === opener.tabId && session.reveal === true,
        ));
    await runPromise(
      openTab({
        threadId: opener.threadId,
        ...(/^https?:/i.test(url) ? { url } : {}),
        runtime: "server",
        ...(opener.profileId === undefined ? {} : { profileId: opener.profileId }),
        colorScheme: opener.colorScheme,
        viewport: opener.setting,
        zoomFactor: opener.zoomFactor,
        openerTabId: opener.tabId,
        ...(opener.control.agentId === null
          ? {}
          : { automationOwner: opener.control.agentId, reveal: false }),
        beforePublish: (snapshot) => {
          const key = tabKey(snapshot.threadId, snapshot.tabId);
          if (opener.control.controller !== null) handoff.openedByPerson(key);
          adoptedPages.set(key, {
            page: popup,
            isolatedContext,
            releaseContext,
            openerTabId: opener.tabId,
            desktopMissed: opener.desktopMissed,
          });
          privateFamily.join(key);
        },
      }),
    ).then(
      async (tab) => {
        if (opener.control.agentId === null) controller?.push({ _tag: "popup", tabId: tab.tabId });
        else if (openerShown)
          await runPromise(
            manager.requestReveal({ threadId: tab.threadId, tabId: tab.tabId, force: true }),
          ).catch(Function.constVoid);
      },
      async () => {
        await popup.close().catch(Function.constVoid);
        await releaseContext?.().catch(Function.constVoid);
      },
    );
  };

  const ensureTab = (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    const pending = pendingTabs.get(key);
    if (pending?.promise) return pending.promise;
    const existing = tabs.get(key);
    if (existing) return Promise.resolve(existing);
    const stalled = Promise.withResolvers<never>();
    void stalled.promise.catch(Function.constVoid);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opening = createTab(snapshot, undefined, {
      start: () => {
        const reason = "The page stopped responding while the tab was being set up.";
        timer = setTimeout(
          () =>
            stalled.reject(
              new ServerBrowserPage.ServerBrowserOperationError({
                tag: "PreviewAutomationTimeoutError",
                message: reason,
                detail: { timeoutMs: DESKTOP_SETUP_TIMEOUT_MS, reason },
              }),
            ),
          DESKTOP_SETUP_TIMEOUT_MS,
        );
      },
      stalled: stalled.promise,
      // `openTab` reserves its key and closes the session on failure, so its setup must end too:
      // Playwright never settles a session's pending commands, even once the socket closes.
      // Any other session outlives a failed setup, so that one waits for the page to recover.
      abandon: pending !== undefined,
    })
      .catch((cause: unknown) => {
        runFork(
          Effect.logWarning(
            isHostSetupError(cause) ? cause.message : "server preview tab failed to start",
          ),
        );
        throw cause;
      })
      .finally(() => {
        clearTimeout(timer);
        pendingTabs.delete(key);
        closedPendingTabs.delete(key);
      });
    pendingTabs.set(key, {
      agentId: snapshot.automationOwner ?? null,
      promise: opening,
      stalled: stalled.promise,
    });
    return opening;
  };

  /** Stops waiting for a stuck desktop page, whose setup goes on for the user. */
  const ensureTabUnlessStalled = (snapshot: PreviewSessionSnapshot) => {
    const opening = ensureTab(snapshot);
    const stalled = pendingTabs.get(tabKey(snapshot.threadId, snapshot.tabId))?.stalled;
    return stalled ? Promise.race([opening, stalled]) : opening;
  };

  const findTab = Effect.fn("ServerBrowser.findTab")(function* (
    threadId: string,
    tabId: string,
    ensure: (snapshot: PreviewSessionSnapshot) => Promise<ServerTab> = ensureTab,
  ) {
    const existing = tabs.get(tabKey(threadId, tabId));
    if (existing && !pendingTabs.get(tabKey(threadId, tabId))?.promise) return existing;
    const { sessions } = yield* manager.list({ threadId: ThreadId.make(threadId) });
    const snapshot = sessions.find(
      (session) => session.tabId === tabId && session.runtime === "server",
    );
    if (!snapshot) return yield* new ServerBrowserTabNotFoundError({ threadId, tabId });
    return yield* Effect.tryPromise({
      try: () => ensure(snapshot),
      catch: (cause) => (isTabNotFound(cause) ? cause : new ServerBrowserLaunchError({ cause })),
    });
  });

  const unavailable = Schema.is(
    Schema.Union([
      PreviewBrowser.PreviewBrowserInstallError,
      PreviewBrowser.PreviewBrowserInstallingError,
      PreviewBrowser.PreviewBrowserUnsupportedError,
    ]),
  );
  const launchFailure = (cause: unknown) =>
    unavailable(cause)
      ? new ServerBrowserPage.ServerBrowserOperationError({
          tag: "PreviewAutomationUnavailableError",
          message: cause.message,
        })
      : ServerBrowserPage.toOperationError(cause);

  const lookupForAutomation = (threadId: string, tabId: string) =>
    findTab(threadId, tabId, ensureTabUnlessStalled).pipe(
      Effect.catchTags({
        ServerBrowserTabNotFoundError: () => Effect.void,
        ServerBrowserLaunchError: ({ cause }) => Effect.fail(launchFailure(cause)),
      }),
    );

  const openingReservations = () =>
    [...pendingTabs.entries()].filter(([key]) => !tabs.has(key)).map(([, pending]) => pending);
  const serverAtTabLimit = () => tabs.size + openingReservations().length >= SERVER_TAB_LIMIT;
  const agentAtTabLimit = (agentSessionId: string) =>
    [...tabs.values()].filter((tab) => tab.control.agentId === agentSessionId).length +
      openingReservations().filter((pending) => pending.agentId === agentSessionId).length >=
    AGENT_TAB_LIMIT;
  const assertTabCapacity = (agentSessionId: string, creating = true) => {
    if ((creating && serverAtTabLimit()) || agentAtTabLimit(agentSessionId))
      throw new BrowserControlInterrupted({
        message: `Too many server browser tabs are open (${AGENT_TAB_LIMIT} per agent session, ${SERVER_TAB_LIMIT} per server). Close one with t3_preview_close or reuse one from preview_status tabs.`,
        reason: "tabLimit",
      });
  };

  // Only claim inside the tab's agent queue, after permission and deadline checks.
  const claimUnownedTab = (tab: ServerTab, agentSessionId: string) => {
    if (tab.control.agentId !== null) return;
    assertTabCapacity(agentSessionId, false);
    if (!tab.control.inherit(null, agentSessionId)) throw new BrowserControlInterrupted();
    broadcastControl(tab);
  };

  const hasActiveViewer = (tab: ServerTab) => tab.viewers.values().some((viewer) => !viewer.paused);

  const isVisible = (tab: ServerTab, explicitReveal = false) =>
    hasActiveViewer(tab) || (tab.desktop !== null && desktopChannel.isShown(tab, !explicitReveal));

  const reclaimingTabs = new Set<ServerTab>();
  const idleAgentTabs = () => {
    const cutoff = Date.now() - AGENT_TAB_IDLE_MS;
    return [...tabs.values()].filter(
      (tab) =>
        tab.control.agentId !== null &&
        !reclaimingTabs.has(tab) &&
        !privacy.isPrivate(tabKey(tab.threadId, tab.tabId)) &&
        // A paused viewer still holds the tab open.
        tab.viewers.size === 0 &&
        !isVisible(tab) &&
        tab.usedAt < cutoff,
    );
  };

  // The desktop app renders every server tab, so idle desktop agent tabs would otherwise
  // hold the server's budget forever. Hidden ones give up their slots, longest idle first,
  // only when an agent needs one and has room for it.
  const freeIdleAgentSlot = async (agentSessionId: string) => {
    if (!serverAtTabLimit() || agentAtTabLimit(agentSessionId)) return;
    const longestIdle = idleAgentTabs().sort((left, right) => left.usedAt - right.usedAt)[0];
    if (longestIdle) {
      reclaimingTabs.add(longestIdle);
      try {
        await runPromise(
          manager.close({ threadId: longestIdle.threadId, tabId: longestIdle.tabId }),
        );
        dropTab(longestIdle, false);
      } finally {
        reclaimingTabs.delete(longestIdle);
      }
    }
  };

  // A Playwright launch must settle before its capacity can be released.
  const openTab = Effect.fn("ServerBrowser.openTab")(function* (
    input: Parameters<typeof manager.open>[0],
    options: { readonly reclaimIdleSlot?: boolean } = {},
  ) {
    let key: string = NodeCrypto.randomUUID();
    const reservation = { agentId: input.automationOwner ?? null };
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          if (input.automationOwner !== undefined) {
            while (
              options.reclaimIdleSlot &&
              serverAtTabLimit() &&
              !agentAtTabLimit(input.automationOwner) &&
              idleAgentTabs().length > 0
            ) {
              await freeIdleAgentSlot(input.automationOwner);
            }
            assertTabCapacity(input.automationOwner);
          }
          pendingTabs.set(key, reservation);
        },
        catch: ServerBrowserPage.toOperationError,
      }),
      () =>
        manager
          .open({
            ...input,
            beforePublish: (snapshot) => {
              pendingTabs.delete(key);
              key = tabKey(snapshot.threadId, snapshot.tabId);
              pendingTabs.set(key, reservation);
              input.beforePublish?.(snapshot);
            },
          })
          .pipe(
            Effect.flatMap((snapshot) =>
              Effect.tryPromise({
                try: () => ensureTab(snapshot),
                catch: launchFailure,
              }).pipe(
                Effect.onError(() =>
                  manager
                    .close({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
                    .pipe(Effect.ignore),
                ),
              ),
            ),
          ),
      () =>
        Effect.sync(() => {
          pendingTabs.delete(key);
        }),
    );
  }, Effect.uninterruptible);

  // Desktop browsing bypasses streamed viewers and server input tracking,
  // so these idle signals only apply to headless tabs.
  const closeIdleAgentTabs = () => {
    for (const tab of idleAgentTabs()) if (tab.desktop === null) dropTab(tab, true);
  };

  const needsPainting = (tab: ServerTab) =>
    tab.working > 0 || tab.recording !== null || [...tab.viewers].some((viewer) => !viewer.paused);

  const syncPainting = (tab: ServerTab) => {
    tab.neededAt = Date.now();
    if (tab.painting || !needsPainting(tab)) return;
    tab.painting = true;
    tab.setPainting?.(true);
    tab.caughtUp = ServerBrowserPage.catchUp(tab.page, tab.cdp);
  };

  // A headless page paints on the CPU whether or not anyone sees it, so an unwatched one stops.
  // Every sweep says so again, so a stop that got lost does not last.
  const stopUnwatchedTabs = () => {
    const cutoff = Date.now() - UNWATCHED_PAINT_MS;
    for (const tab of tabs.values()) {
      if (!tab.setPainting || needsPainting(tab) || tab.neededAt > cutoff) continue;
      tab.painting = false;
      tab.setPainting(false);
    }
  };

  const whilePainting = async <A>(
    tab: ServerTab,
    run: () => Promise<A>,
    agent: boolean,
    leavesPage: boolean,
  ): Promise<A> => {
    tab.working += 1;
    if (agent) tab.usedAt = tab.actedAt = Date.now();
    syncPainting(tab);
    try {
      // `run` then checks that the request has time left and the tab still the same owner.
      if (agent && !leavesPage && !tab.dialog) await tab.caughtUp;
      return await run();
    } finally {
      tab.working -= 1;
      syncPainting(tab);
    }
  };

  const latestThreadTab = (threadId: string, agentSessionId?: string) => {
    const threadTabs = [...tabs.values()].filter((tab) => tab.threadId === threadId);
    return (
      threadTabs
        .filter((tab) => tab.control.agentId === agentSessionId)
        .sort((left, right) => right.createdAt - left.createdAt)[0] ??
      threadTabs.sort(
        (left, right) =>
          Number(isVisible(right)) - Number(isVisible(left)) || right.actedAt - left.actedAt,
      )[0]
    );
  };

  const tabOwner = (tab: ServerTab) =>
    tab.control.controller !== null ||
    tab.control.held ||
    privacy.isPrivate(tabKey(tab.threadId, tab.tabId))
      ? ("human" as const)
      : tab.control.agentId !== null && !handoff.ownerEnded(tab.control)
        ? ("agent" as const)
        : ("unclaimed" as const);

  const resolveReportedProfiles = (input: PreviewReportProfilesInput) => {
    const profiles = resolveBrowserProfiles(input.profiles);
    return {
      profiles,
      defaultProfileId:
        findBrowserProfile(profiles, input.defaultProfileId)?.id ?? DEFAULT_BROWSER_PROFILE_ID,
    };
  };

  // Clients report profiles only when they connect, so the catalog at the last report is
  // kept on disk for agents and scheduled tasks that open a profile after a restart.
  const savedProfilesPath = NodePath.join(
    config.stateDir,
    "server-browser",
    "reported-profiles.json",
  );
  const fileServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const saveProfilesLock = yield* Semaphore.make(1);
  let savedProfiles = yield* (yield* FileSystem.FileSystem).readFileString(savedProfilesPath).pipe(
    Effect.tapError((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("failed to read saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => ""),
  );
  const reportsByClient = new Map<number, PreviewReportProfilesInput>();
  let nextClient = 0;
  let reportedProfiles: {
    readonly profiles: ReadonlyArray<BrowserProfile>;
    readonly defaultProfileId: string;
  } | null = yield* decodeSavedProfiles(savedProfiles).pipe(
    Effect.map(resolveReportedProfiles),
    Effect.tapError((cause) =>
      savedProfiles === ""
        ? Effect.void
        : Effect.logWarning("ignoring invalid saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => null),
  );
  // Only reports change what is saved, so the order clients disconnect in at shutdown,
  // even while a save waits for the lock, cannot shrink the saved catalog.
  let catalogToSave = reportedProfiles;
  // Agent recordings encode here, so they need the client's Browser recording frame rate. The
  // last report outlives the client, which lets agents record while no client is connected.
  let recordingFrameRate = DEFAULT_BROWSER_RECORDING_FRAME_RATE;

  // Each client reports only the profiles in its own settings, so the catalog is
  // their union while they stay connected. The last catalog stays usable after
  // every client disconnects, as a single report did before.
  const rebuildReportedProfiles = () => {
    const byId = new Map<string, BrowserProfile>();
    let latest: PreviewReportProfilesInput | undefined;
    for (const report of reportsByClient.values()) {
      for (const profile of report.profiles) byId.set(profile.id, profile);
      latest = report;
    }
    if (latest === undefined) return;
    reportedProfiles = resolveReportedProfiles({
      profiles: [...byId.values()],
      defaultProfileId: latest.defaultProfileId,
    });
  };

  const saveReportedProfiles = Effect.fn("ServerBrowser.saveReportedProfiles")(function* () {
    if (catalogToSave === null) return;
    const contents = encodeSavedProfiles({
      profiles: catalogToSave.profiles.filter((profile) => !isBuiltInBrowserProfileId(profile.id)),
      defaultProfileId: catalogToSave.defaultProfileId,
    });
    if (contents === savedProfiles) return;
    yield* writeFileStringAtomically({ filePath: savedProfilesPath, contents }).pipe(
      Effect.provideContext(fileServices),
      Effect.tap(() =>
        Effect.sync(() => {
          savedProfiles = contents;
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("failed to save reported browser profiles", { cause }),
      ),
    );
  }, saveProfilesLock.withPermits(1));

  const profileReporter: ServerBrowser["Service"]["profileReporter"] = Effect.acquireRelease(
    Effect.sync(() => nextClient++),
    (client) =>
      Effect.sync(() => {
        reportsByClient.delete(client);
        rebuildReportedProfiles();
      }),
  ).pipe(
    Effect.map(
      (client): ProfileReporter =>
        (input) =>
          Effect.sync(() => {
            if (input.recordingFrameRate !== undefined)
              recordingFrameRate = input.recordingFrameRate;
            reportsByClient.delete(client);
            reportsByClient.set(client, input);
            rebuildReportedProfiles();
            catalogToSave = reportedProfiles;
          }).pipe(
            Effect.andThen(saveReportedProfiles),
            // A disconnect, even while an earlier save holds the lock, must not drop this
            // report's save or leave the saved-content cache stale.
            Effect.uninterruptible,
          ),
    ),
  );

  const profileStatus = () => {
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    return {
      profiles: profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        ...(profile.kind === "incognito" ? { incognito: true } : {}),
      })),
      ...(reportedProfiles ? { defaultProfileId: reportedProfiles.defaultProfileId } : {}),
    };
  };

  const resolveOpenProfile = (requested: string | undefined): string | undefined => {
    if (requested === undefined) return reportedProfiles?.defaultProfileId;
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    const wanted = requested.toLowerCase();
    const match =
      findBrowserProfile(profiles, requested) ??
      profiles.find((profile) => profile.name.toLowerCase() === wanted);
    if (match) return match.id;
    throw new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationUnknownProfileError",
      message: `No browser profile is named "${requested}". Use one of: ${profiles
        .map((profile) => `${profile.name} (id ${profile.id})`)
        .join(", ")}.`,
    });
  };

  const loadErrorOf = (tab: ServerTab): PreviewAutomationLoadError | undefined => {
    if (tab.crash) return tab.crash;
    if (!tab.page.url().startsWith("chrome-error://")) return undefined;
    // A desktop failure from before CDP attached is superseded by any navigation we observe.
    if (tab.loadError || !tab.desktop || tab.navigationGeneration > 0) return tab.loadError;
    const reported = desktopChannel.loadFailure({ threadId: tab.threadId, tabId: tab.tabId });
    return reported && { ...reported, url: ServerBrowserPage.withoutDataPayload(reported.url) };
  };

  const diagnosticUrl = (value: string | null) => {
    const url = value && URL.parse(value);
    if (!url) return null;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return ServerBrowserPage.withoutDataPayload(url.href);
  };

  const assertNavigationSucceeded = (tab: ServerTab) => {
    const failure = loadErrorOf(tab);
    if (failure) {
      const url = diagnosticUrl(failure.url) ?? "the requested page";
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Navigation to ${url} failed: ${failure.description}`,
        detail: { ...failure, url },
      });
    }
  };

  const withinStatusDeadline = <A>(read: Promise<A>, late: () => A): Promise<A> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<A>((resolve) => {
      timer = setTimeout(() => resolve(late()), STATUS_READ_MS);
    });
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
  };

  /**
   * Chromium answers a resize only once an open dialog or busy script is done. It still applies
   * then, so later work need not wait for it.
   */
  const dropViewerSize = async (tab: ServerTab) => {
    if (tab.closing) return;
    await withinStatusDeadline(
      applySetting(tab, tab.setting).catch(Function.constVoid),
      Function.constVoid,
    );
  };

  const statusUrlOf = (tab: ServerTab, loadError = loadErrorOf(tab)): string | null => {
    const url = ServerBrowserPage.withoutDataPayload(tab.page.url());
    return loadError?.url ?? (url === "about:blank" ? null : url);
  };

  const listThreadTabs = (
    threadId: string,
    agentSessionId?: string,
    tab?: ServerTab,
    visible = false,
  ) =>
    [...tabs.values()]
      .filter((candidate) => candidate.threadId === threadId && candidate.control.isOpen)
      .map((candidate) => ({
        tabId: candidate.tabId,
        engine: candidate.engine,
        profileName: candidate.profileName,
        ...(privacy.isPrivate(tabKey(candidate.threadId, candidate.tabId))
          ? { url: null, privateSignIn: true }
          : { url: diagnosticUrl(statusUrlOf(candidate)) }),
        ...(candidate.openerTabId === undefined ? {} : { openerTabId: candidate.openerTabId }),
        owner: tabOwner(candidate),
        ownedByCaller: candidate.control.agentId === agentSessionId,
        visible: candidate === tab ? visible : isVisible(candidate),
        ...(candidate.profileId === undefined ? {} : { profileId: candidate.profileId }),
      }));

  const isBaseViewport = Schema.is(PreviewViewportSize);
  const statusWithTitle = async (
    tab: ServerTab | undefined,
    agentSessionId?: string,
    explicitReveal = false,
    options: {
      readonly request?: PreviewAutomationRequest;
      readonly reloaded?: boolean | undefined;
    } = {},
  ): Promise<PreviewAutomationStatus> => {
    if (!tab) {
      const threadId = options.request?.threadId;
      const requestedTabId = options.request?.tabId;
      const goneReason =
        threadId && requestedTabId
          ? goneTabs.reason(
              tabKey(threadId, requestedTabId),
              agentSessionId,
              requestedTabId,
              (await runPromise(manager.list({ threadId }))).serverEpoch,
            )
          : undefined;
      return {
        ...(goneReason ? { goneReason } : {}),
        ...(goneReason === "browserExited" ? { health: "browserUnavailable" } : {}),
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        ...profileStatus(),
        tabs: threadId ? listThreadTabs(threadId, agentSessionId) : [],
      };
    }
    const key = tabKey(tab.threadId, tab.tabId);
    const wasPrivate = privacy.watch(key);
    const threadTabs = (visible: boolean) =>
      listThreadTabs(tab.threadId, agentSessionId, tab, visible);
    const signInNotice = signInCopies.notice(key, { id: tab.profileId, name: tab.profileName });
    const details = {
      runtime: tab.desktop ? ("desktop" as const) : ("server" as const),
      engine: tab.engine,
      storeClass: tab.storeClass,
      profileName: tab.profileName,
      ...(tab.profileId === undefined ? {} : { profileId: tab.profileId }),
      ...(signInNotice ? { profileWarning: signInNotice } : {}),
    };
    const privateStatus = () => {
      const visible = isVisible(tab, explicitReveal);
      return {
        ...details,
        ...privateTabStatus({
          tabId: tab.tabId,
          visible,
          ...(visible ? {} : { notVisibleReason: NOT_VISIBLE_REASON }),
          ownedByCaller: tab.control.agentId === agentSessionId,
          generation: tab.control.generation,
          tabs: threadTabs(visible),
        }),
        health: "privateSignIn" as const,
      };
    };
    if (privacy.isPrivate(key)) return privateStatus();
    const loadError = loadErrorOf(tab);
    const statusUrl = statusUrlOf(tab, loadError);
    // The existing title read needs a responsive renderer. Blank tabs can run scripts too.
    const [viewport, title] = await Promise.all([
      // A late measurement still lands in desktopViewport for the next status.
      tab.desktop
        ? withinStatusDeadline(desktopStatusViewport(tab), () => tab.desktopViewport)
        : layoutSize(tab),
      tab.dialog ||
      tab.crash ||
      loadError?.url === "about:blank" ||
      (statusUrl === null && !options.request)
        ? null
        : withinStatusDeadline<string | null | undefined>(
            (statusUrl === null
              ? tab.cdp.send("Runtime.evaluate", { expression: "0" }).then(() => null)
              : committedTitle(tab, tab.page.url())
            ).catch(() => null),
            () => undefined,
          ),
    ]);
    tab.control.assertOpen();
    if (wasPrivate()) return privateStatus();
    // Viewers and desktop reports can change during the title and viewport reads.
    const visible = isVisible(tab, explicitReveal);
    const baseViewport = tab.desktop ? null : tab.page.viewportSize();
    return {
      ...details,
      navigationGeneration: tab.navigationGeneration,
      pendingMutationCount: tab.submission.pendingMutationCount,
      zoomFactor: tab.zoomFactor,
      ...(isBaseViewport(baseViewport) ? { baseViewport } : {}),
      available: true,
      visible,
      ...(visible ? {} : { notVisibleReason: NOT_VISIBLE_REASON }),
      ...(tab.desktopMissed ? { profileWarning: DESKTOP_MISSED_WARNING } : {}),
      tabId: tab.tabId,
      url: statusUrl,
      title: title || null,
      health: tabHealth({
        human: tabOwner(tab) === "human",
        crashed: !!tab.crash,
        dialog: !!tab.dialog,
        stalled: title === undefined,
        loading: tab.loading,
      }),
      ...(options.reloaded ? { reloaded: true } : {}),
      loading: tab.loading,
      ...(loadError ? { loadError } : {}),
      control: {
        owner: tabOwner(tab),
        ownedByCaller: tab.control.agentId === agentSessionId,
        generation: tab.control.generation,
        ...tab.control.handoffStatus,
        droppedInputs: tab.droppedInputs,
        qualifyingSnapshotRequired: handoff.needsSnapshot(tab.control, agentSessionId),
      },
      dialog: dialogStatus(tab),
      fileChooser: tab.fileChooser
        ? { multiple: tab.fileChooser.chooser.isMultiple(), accept: tab.fileChooser.accept }
        : null,
      viewportSetting: tab.setting,
      ...(viewport ? { viewport } : {}),
      tabs: threadTabs(visible),
      ...profileStatus(),
      downloads: [
        ...tab.downloads.flatMap(({ private: isPrivate, ...download }) =>
          isPrivate ? [] : [{ ...download, state: "complete" as const }],
        ),
        ...tab.unfinishedDownloads.list(),
      ],
    };
  };

  const resolveNavigationUrl = (input: PreviewAutomationNavigateInput) => {
    if (input.url !== undefined) return normalizePreviewUrl(input.url);
    const target = input.target!;
    if (target.kind === "url") return normalizePreviewUrl(target.url);

    const path = target.path ?? "";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") || path === "" ? path : `/${path}`}`;
  };

  /** A pending dialog also leaves the probe unanswered, but its script is waiting, not stuck. */
  const leaveBusyPage = (tab: ServerTab, cdp: CDPSession, budgetMs?: number) =>
    tab.dialog ? Promise.resolve() : ServerBrowserPage.stopUnresponsiveScript(cdp, budgetMs);

  const navigate = async (
    tab: ServerTab,
    url: string,
    readiness: "load" | "domContentLoaded" | "none",
    timeout: number,
    startedAt = performance.now(),
  ) => {
    tab.pendingInitialRequestUrl = null;
    const remaining = () => Math.max(1, timeout - (performance.now() - startedAt));
    const stopped = await leaveBusyPage(tab, tab.cdp, remaining() / 2);
    const retry = stopped && url === tab.page.url();
    // Chromium would still open the page, although the agent hears that it did not.
    if (performance.now() - startedAt >= timeout)
      throw new DOMException("This navigation expired before it could start.", "TimeoutError");
    if (tab.dialog)
      throw new BrowserControlInterrupted({
        message: "A browser dialog is pending. Read preview_status and use preview_dialog first.",
        reason: "dialogPending",
      });
    const navigation = settleOnAuth(tab, () =>
      tab.page.goto(url, { timeout: remaining(), waitUntil: "commit" }),
    );
    if (readiness === "none") {
      tab.control.track(navigation);
      return;
    }
    // Once the target commits, a stalled subresource only delays readiness; report the loading tab.
    const ready = () =>
      tab.page
        .waitForLoadState(readiness === "domContentLoaded" ? "domcontentloaded" : "load", {
          timeout: remaining(),
        })
        .catch((cause: unknown) => {
          if (!(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
        });
    const loaded = navigation
      .then(() => {
        if (tab.dialog?.type !== "auth") return settleOnAuth(tab, ready);
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("Download is starting")) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: `${url} is a file this browser cannot show, so it was downloaded instead. preview_status lists it under downloads.`,
          });
        }
        if (/ERR_[A-Z_]+/.test(message)) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: `Navigation to ${url} failed: ${ServerBrowserPage.parseNetError(message).description}`,
          });
        }
        throw ServerBrowserPage.toOperationError(cause, timeout);
      });
    await ServerBrowserPage.orDialog(tab.page, loaded, Function.constVoid);
    assertNavigationSucceeded(tab);
    return !!retry && !tab.dialog;
  };

  const withCaptureLock = <A>(tab: ServerTab, operation: () => Promise<A>): Promise<A> => {
    const run = tab.captureLock.then(() => {
      if (tab.closing) throw new Error("The preview tab closed.");
      return operation();
    });
    tab.captureLock = run.then(Function.constVoid, Function.constVoid);
    return run;
  };

  // Pointer positions are page CSS pixels, so zoom shrinks the width they scale against.
  const recordingCssWidth = (tab: ServerTab, fallback: number = UNATTACHED_FILL_VIEWPORT.width) => {
    if (tab.desktop) {
      return tab.desktopViewportMeasuredChanges === tab.desktopViewportChanges
        ? tab.desktopViewport?.width
        : undefined;
    }
    const width = tab.page.viewportSize()?.width;
    return width === undefined ? fallback : Math.max(1, Math.round(width / tab.zoomFactor));
  };

  const captureRecordingFrame = async (
    tab: ServerTab,
    capture: () => Promise<string | undefined>,
  ) => {
    if (tab.desktop) await layoutSize(tab);
    const width = recordingCssWidth(tab);
    if (width === undefined) return;
    const changes = tab.desktopViewportChanges;
    const data = await capture();
    if (data !== undefined && changes === tab.desktopViewportChanges) return [data, width] as const;
  };

  const startRecording = (tab: ServerTab, signal: AbortSignal): Promise<Recording> => {
    const starting = withCaptureLock(tab, async () => {
      signal.throwIfAborted();
      if (tab.recording?.crashed) {
        await retireRecording(tab, tab.recording);
        throw recorderCrashed("during the recording");
      }
      if (tab.recording) return tab.recording;
      const encoder = await contexts.scratchPage();
      let session: CDPSession | null = null;
      let encoderCrashed = false;
      let recording: Recording | null = null;
      encoder.once("crash", () => {
        encoderCrashed = true;
        if (!recording) return;
        recording.crashed = true;
        void recording.session.send("Page.stopScreencast").catch(Function.constVoid);
      });
      try {
        await encoder.evaluate(ServerBrowserPage.recordingEncoderScript(recordingFrameRate));
        // Seed idle pages before returning so an immediate stop has a frame to encode.
        const firstFrame = await captureRecordingFrame(tab, () =>
          ServerBrowserPage.captureViewport(tab.cdp, {
            format: "jpeg",
            quality: RECORDING_SCREENCAST.quality,
          }),
        );
        if (firstFrame) {
          await encoder.evaluate(
            ([data, width]) =>
              (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
            firstFrame,
          );
        }
        const opened = await tab.page.context().newCDPSession(tab.page);
        session = opened;
        const framesInFlight = new Set<Promise<void>>();
        // Chrome withholds frames while acks are outstanding, so ack on arrival and let a
        // slow encoder skip to the newest frame instead of throttling the capture.
        let pendingFrame: { data: string; width: number | undefined; changes: number } | null =
          null;
        const deliverPending = async () => {
          while (pendingFrame) {
            const next = pendingFrame;
            pendingFrame = null;
            let width = next.width;
            if (next.changes !== tab.desktopViewportChanges) continue;
            if (width === undefined && !tab.dialog) {
              await (tab.desktopViewportNext ?? tab.desktopViewportRead);
              if (next.changes !== tab.desktopViewportChanges) continue;
              if (tab.desktopViewportStale && !tab.dialog) await measureDesktopViewport(tab);
              if (next.changes !== tab.desktopViewportChanges) continue;
              width = recordingCssWidth(tab);
            }
            if (width === undefined) continue;
            const accepted = await encoder
              .evaluate(
                ([data, width]) =>
                  (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
                [next.data, width] as const,
              )
              .catch(() => !encoderCrashed);
            if (!accepted) {
              pendingFrame = null;
              await opened.send("Page.stopScreencast").catch(Function.constVoid);
            }
          }
        };
        opened.on("Page.screencastFrame", (frame) => {
          void opened
            .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
            .catch(Function.constVoid);
          if (recording?.stopping) return;
          const delivering = framesInFlight.size > 0;
          pendingFrame = {
            data: frame.data,
            width: recordingCssWidth(tab, frame.metadata.deviceWidth),
            changes: tab.desktopViewportChanges,
          };
          if (delivering) return;
          const delivered: Promise<void> = deliverPending().finally(() =>
            framesInFlight.delete(delivered),
          );
          framesInFlight.add(delivered);
        });
        await opened.send("Page.startScreencast", RECORDING_SCREENCAST);
        if (tab.closing) throw new Error("The tab closed while the recording started.");
        if (encoderCrashed) throw recorderCrashed("while the recording started");
        signal.throwIfAborted();
        recording = {
          encoder,
          session: opened,
          startedAt: new Date().toISOString(),
          framesInFlight,
          screencastParams: Promise.resolve(),
          stopping: false,
          crashed: false,
        };
        tab.recording = recording;
        return recording;
      } catch (cause) {
        await encoder.close().catch(Function.constVoid);
        await session?.detach().catch(Function.constVoid);
        throw encoderCrashed ? recorderCrashed("while the recording started") : cause;
      }
    });
    tab.recordingStart = starting;
    return starting.finally(() => {
      if (tab.recordingStart === starting) tab.recordingStart = null;
    });
  };

  // Like viewers, recordings queue a restart behind any unanswered stop even
  // after the snapshot stops waiting for that session.
  const setRecordingScreencast = (tab: ServerTab, recording: Recording, paused: boolean) => {
    recording.screencastParams = recording.screencastParams.then(async () => {
      if (
        tab.recording !== recording ||
        recording.crashed ||
        (!paused && (tab.capturing > 0 || recording.stopping))
      )
        return;
      await recording.session
        .send(
          paused ? "Page.stopScreencast" : "Page.startScreencast",
          paused ? undefined : RECORDING_SCREENCAST,
        )
        .catch(Function.constVoid);
    });
    return recording.screencastParams;
  };

  // A stalled viewer or recording keeps its own late answer; the capture goes on without it.
  const settleScreencasts = async (pending: ReadonlyArray<Promise<unknown> | undefined>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.all(pending).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SCREENCAST_SETTLE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    return settled;
  };

  const withScreencastsPaused = <A>(tab: ServerTab, capture: () => Promise<A>): Promise<A> =>
    withCaptureLock(tab, async () => {
      tab.capturing += 1;
      const recording = tab.recording;
      try {
        await settleScreencasts([
          ...[...tab.viewers].map((viewer) => viewer.pause()),
          recording ? setRecordingScreencast(tab, recording, true) : undefined,
        ]);
        return await capture();
      } finally {
        tab.capturing -= 1;

        await settleScreencasts([
          ...[...tab.viewers].map((viewer) => viewer.resume()),
          recording && tab.recording === recording
            ? setRecordingScreencast(tab, recording, false)
            : undefined,
        ]);
      }
    });

  const stopRecording = (tab: ServerTab) =>
    withCaptureLock(tab, async () => {
      const recording = tab.recording;
      if (!recording) {
        throw new ServerBrowserPage.ServerBrowserOperationError({
          tag: "PreviewAutomationRecordingNotActiveError",
          message: "No recording is active for this tab.",
        });
      }
      const crashedBeforeStop = recording.crashed;
      try {
        if (crashedBeforeStop) throw recorderCrashed("during the recording");
        recording.stopping = true;
        const screencastStopped = await settleScreencasts([
          setRecordingScreencast(tab, recording, true),
        ]);
        if (!screencastStopped) {
          runFork(
            Effect.logWarning("preview recording screencast stop timed out", { tabId: tab.tabId }),
          );
        }
        await (screencastStopped
          ? Promise.all(recording.framesInFlight)
          : settleScreencasts([...recording.framesInFlight]));
        // A screencast can miss the last paint when the page goes idle.
        if (screencastStopped && !tab.closing && !tab.dialog) {
          const finalFrame = await captureRecordingFrame(tab, () =>
            ServerBrowserPage.captureFinalRecordingFrame(tab.cdp, RECORDING_SCREENCAST.quality),
          );
          if (finalFrame) {
            await recording.encoder
              .evaluate(
                ([data, width]) =>
                  (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
                finalFrame,
              )
              .catch(Function.constVoid);
          }
        }
        const { mimeType, count, bytes } = (await stopRecordingEncoder(
          recording,
          screencastStopped,
        )) ?? { mimeType: null, count: 0, bytes: 0 };
        // Checked before the transfer so an oversized video never lands in this process.
        if (bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationRecordingTooLargeError",
            message: "The recording is larger than the attachment limit.",
          });
        }
        if (!mimeType || bytes === 0) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: screencastStopped
              ? "The recording captured no frames."
              : "The recording's screencast stop timed out; the recording was discarded.",
          });
        }
        const extension = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
        const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}-${extension}`;
        const path = NodePath.join(config.attachmentsDir, `${pendingId}.${extension}`);
        await NodeFSP.mkdir(config.attachmentsDir, { recursive: true });
        if (bytes >= RECORDING_BINARY_EXPORT_MIN_BYTES) {
          const stagedPath = `${path}.partial`;
          try {
            const [download] = await Promise.all([
              recording.encoder.waitForEvent("download", {
                timeout: RECORDING_DOWNLOAD_TIMEOUT_MS,
              }),
              recording.encoder.evaluate(() =>
                (globalThis as unknown as EncoderWindow).__t3Recorder.download(),
              ),
            ]);
            await download.saveAs(stagedPath);
            if ((await NodeFSP.stat(stagedPath)).size !== bytes) {
              throw new Error("The recording download is incomplete.");
            }
            await NodeFSP.rename(stagedPath, path);
          } finally {
            await NodeFSP.rm(stagedPath, { force: true }).catch(Function.constVoid);
          }
        } else {
          const chunks: Array<Buffer> = [];
          for (let index = 0; index < count; index += 1) {
            const chunk = await recording.encoder.evaluate(
              (chunkIndex) =>
                (globalThis as unknown as EncoderWindow).__t3Recorder.chunk(chunkIndex),
              index,
            );
            chunks.push(Buffer.from(chunk, "base64"));
          }
          const data = Buffer.concat(chunks);
          if (data.byteLength !== bytes) throw new Error("The recording transfer is incomplete.");
          await NodeFSP.writeFile(path, data);
        }
        return {
          id: pendingId,
          tabId: tab.tabId,
          path,
          mimeType: mimeType.split(";")[0]!,
          sizeBytes: bytes,
          createdAt: new Date().toISOString(),
          uploadedAttachmentId: pendingId,
        };
      } catch (cause) {
        throw !crashedBeforeStop && recording.crashed
          ? recorderCrashed("while the recording was finishing")
          : cause;
      } finally {
        await retireRecording(tab, recording);
      }
    });

  const stopRecordingEncoder = async (recording: Recording, screencastStopped: boolean) => {
    const stopping = recording.encoder.evaluate(() =>
      (globalThis as unknown as EncoderWindow).__t3Recorder.stop(),
    );
    if (screencastStopped) return stopping;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const result = await Promise.race([
      stopping.catch((cause) => (!timedOut && recording.crashed ? Promise.reject(cause) : null)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, RECORDING_DOWNLOAD_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    return result;
  };

  // Retire before cleanup so a late queued restart cannot revive this
  // recording. Cleanup acknowledgements must not keep the capture lock.
  const retireRecording = async (tab: ServerTab, recording: Recording) => {
    tab.recording = null;
    await settleScreencasts([
      recording.session.detach().catch(Function.constVoid),
      recording.encoder.close().catch(Function.constVoid),
    ]);
  };

  let pointerSequence = 0;
  const pointerFor = (tab: ServerTab): ServerBrowserPage.PointerReporter | undefined => {
    if (!hasActiveViewer(tab) && !tab.recording && !tab.desktop) return undefined;
    return async ({ x, y }, phase) => {
      const encoder = tab.recording?.encoder;
      const hasViewer = hasActiveViewer(tab);
      if (!hasViewer && !encoder && !tab.desktop) return;
      // A desktop tab off screen still gets the cursor's position, but nobody sees it glide there.
      const watched =
        hasViewer || encoder || desktopChannel.isShown(tab) || desktopChannel.isRecording(tab);
      const show = (next: "move" | "click") => {
        const sequence = ++pointerSequence;
        for (const viewer of tab.viewers) {
          if (!viewer.paused) viewer.push({ _tag: "pointer", phase: next, x, y, sequence });
        }
        if (tab.desktop)
          runFork(
            desktopChannel.pointer(
              { threadId: tab.threadId, tabId: tab.tabId },
              { phase: next, x, y },
            ),
          );
        return encoder
          ?.evaluate(
            ([px, py, click]) =>
              (globalThis as unknown as EncoderWindow).__t3Recorder?.cursor(px, py, click),
            [x, y, next === "click"] as const,
          )
          .catch(Function.constVoid);
      };
      // A recording dispatches only once its cursor glide lands, so the video and the page agree.
      // The glide starts when the encoder page runs the call, so the wait starts after it has.
      // A closing or stalled encoder never answers, so that wait is capped at one glide.
      const glideMs = encoder ? ServerBrowserPage.RECORDING_CURSOR_GLIDE_MS : AGENT_CURSOR_MOVE_MS;
      const moved = show("move");
      if (watched) {
        await Promise.race([moved, sleepUntil(Date.now() + glideMs)]);
        await sleepUntil(Date.now() + glideMs);
      }
      if (phase !== "click") return;
      void show("click");
      if (watched) await sleepUntil(Date.now() + AGENT_CURSOR_CLICK_LEAD_MS);
    };
  };

  const recordAction = <A>(tab: ServerTab, action: string, run: () => Promise<A>): Promise<A> => {
    const wasPrivate = privacy.watch(tabKey(tab.threadId, tab.tabId));
    const event: {
      -readonly [K in keyof PreviewAutomationActionEvent]: PreviewAutomationActionEvent[K];
    } = {
      id: NodeCrypto.randomUUID(),
      action,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    pushBounded(tab.actionTimeline, event, ACTION_TIMELINE_LIMIT);
    return run().then(
      (result) => {
        event.status = "succeeded";
        event.completedAt = new Date().toISOString();
        return result;
      },
      (cause: unknown) => {
        event.status = "failed";
        event.completedAt = new Date().toISOString();
        if (!wasPrivate()) {
          event.error = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
        }
        throw cause;
      },
    );
  };

  /** Jones: private copies of desktop-drawn tabs. SignInCopies owns the rules. */
  const signInCopies = makeSignInCopies<ServerTab>({
    isOpen: (key) => tabs.has(key) || pendingTabs.has(key),
    isPrivate: privacy.isPrivate,
    keepPrivate: privacy.keepPrivate,
    asked: privacy.asked,
    open: ({ threadId, tabId, agentId, profileId }, url, beforePublish) =>
      runPromise(
        openTab(
          {
            threadId: ThreadId.make(threadId),
            url,
            runtime: "server",
            profileId: profileId ?? resolveOpenProfile(undefined) ?? DEFAULT_BROWSER_PROFILE_ID,
            // Clients show it where they show the tab it stands in for, and return there after.
            openerTabId: tabId,
            reveal: false,
            automationOwner: agentId,
            beforePublish: (snapshot) => beforePublish(tabKey(snapshot.threadId, snapshot.tabId)),
          },
          { reclaimIdleSlot: true },
        ),
      ),
    load: async (tab) => {
      await tab.initialNavigation;
      assertNavigationSucceeded(tab);
    },
    close: async (tab) => {
      await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      dropTab(tab, false);
    },
  });

  const openSignInCopy = async (source: SignInSource) => {
    const key = await signInCopies.request(source);
    const tabId = key.slice(source.threadId.length + 1);
    const tab = await runPromise(lookupForAutomation(source.threadId, tabId));
    if (!tab) throw noServerTab();
    // Asking again must not pull the tab in front of a person who already took it.
    if (privacy.owner(key) === null)
      await runPromise(manager.requestReveal({ threadId: tab.threadId, tabId, force: true }));
    return statusWithTitle(tab, source.agentId, true);
  };

  /** Jones: a tab only a desktop app knows, which agents cannot use but can have copied. */
  const desktopSource = async (
    request: PreviewAutomationRequest,
  ): Promise<SignInSource | undefined> => {
    const { threadId, tabId, agentSessionId } = request;
    if (tabId === undefined || !agentSessionId || tabs.has(tabKey(threadId, tabId))) return;
    const { sessions } = await runPromise(manager.list({ threadId }));
    const session = sessions.find((item) => item.tabId === tabId && item.runtime !== "server");
    if (!session) return;
    const { navStatus, profileId } = session;
    return {
      key: tabKey(threadId, tabId),
      threadId,
      tabId,
      agentId: agentSessionId,
      profileId,
      address: navStatus._tag === "Success" || navStatus._tag === "Loading" ? navStatus.url : null,
      remote: true,
    };
  };

  const noServerTab = () =>
    new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationTabNotFoundError",
      message: "No server preview tab is open for this thread. Call preview_open first.",
    });

  const requireTab = async (request: PreviewAutomationRequest) => {
    if (!request.agentSessionId)
      throw new BrowserControlInterrupted({
        message: "The agent session is missing. Reconnect the provider.",
      });
    const owned = [...tabs.values()].filter(
      (tab) => tab.threadId === request.threadId && tab.control.agentId === request.agentSessionId,
    );
    if (!request.tabIdExplicit && !request.tabIdSelected && owned.length > 1)
      throw new BrowserControlInterrupted({
        message:
          "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
        reason: "tabRequired",
      });
    const tab =
      request.tabId === undefined
        ? latestThreadTab(request.threadId, request.agentSessionId)
        : await runPromise(lookupForAutomation(request.threadId, request.tabId));
    if (!tab) throw noServerTab();
    privacy.assertAgentMayUse(tabKey(tab.threadId, tab.tabId));
    if (READ_OPERATIONS.has(request.operation)) return tab;
    // Asking for private sign-in takes nothing from the person who already has the tab.
    if (
      tab.control.held ||
      (tab.control.controller !== null && request.operation !== "privateSignIn")
    )
      throw new BrowserControlInterrupted({
        message: "A human controls this tab.",
        reason: "humanControl",
      });
    // Closing loses the page, so an inherited tab closes only when the agent names it.
    if (
      request.operation !== "recordingStop" &&
      (request.operation !== "close" || request.tabIdExplicit)
    )
      await runPromise(handoff.claim(tab.control, request.agentSessionId));
    if (!tab.control.agentMayAct(request.agentSessionId))
      throw new BrowserControlInterrupted({
        message:
          "This tab belongs to another agent session. You can read it, but open your own tab to act.",
        reason: "agentMismatch",
      });
    return tab;
  };

  const markUsed = (request: PreviewAutomationRequest) => {
    const now = Date.now();
    for (const tab of tabs.values()) {
      if (
        tab.threadId === request.threadId &&
        (tab.control.agentId === request.agentSessionId || tab.tabId === request.tabId)
      ) {
        tab.usedAt = now;
        if (request.operation !== "status") tab.actedAt = now;
      }
    }
  };

  /** Jones: what a person just did in the page gets the same idle time as an agent's work. */
  const markWatched = (tab: ServerTab) => {
    tab.usedAt = Date.now();
  };

  const runOperation = async (
    request: PreviewAutomationRequest & {
      readonly [PreviewAutomationBroker.onEvaluationTarget]?: (tabId: string) => void;
    },
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const input = request.input;
    const targeted = request.tabIdExplicit || request.tabIdSelected;
    // Before anything looks a named tab up, which would open its page again if it had none.
    if (
      request.tabId !== undefined &&
      request.operation !== "status" &&
      !(
        request.operation === "open" &&
        (!targeted || (input as PreviewAutomationOpenInput).reuseExistingTab === false)
      )
    )
      privacy.assertAgentMayUse(tabKey(request.threadId, request.tabId));
    const refresh = handoff.refresh(
      [...tabs.values()]
        .filter((tab) => tab.threadId === request.threadId)
        .map((tab) => tab.control),
      request.agentSessionId,
    );
    // Resolve dialogs outside the queue to unblock waiting clicks. Watch the same tab
    // through both ownership checks, the answer and the resulting status read.
    if (request.operation === "dialog") {
      const tabId =
        request.tabId ?? latestThreadTab(request.threadId, request.agentSessionId)?.tabId;
      if (tabId === undefined) throw noServerTab();
      return privacy.guard(tabKey(request.threadId, tabId), async (check) => {
        await runPromise(refresh);
        check();
        const tab = await requireTab({ ...request, tabId });
        check();
        tab.control.assertOpen();
        if (tab.control.held || tab.control.controller !== null)
          throw new BrowserControlInterrupted({
            message: "A human controls this tab.",
            reason: "humanControl",
          });
        const { dialogId, accept, promptText, authChallengeId } =
          input as PreviewAutomationDialogInput;
        if (tab.dialog?.type === "auth" && accept)
          throw new BrowserControlInterrupted({
            message: "Enter HTTP sign-in credentials in the Browser panel.",
            reason: "dialogPending",
          });
        await resolveDialog(tab, { dialogId, accept, promptText, authChallengeId });
        check();
        return statusWithTitle(tab, request.agentSessionId);
      });
    }
    await runPromise(refresh);
    switch (request.operation) {
      case "status": {
        const requested =
          request.tabId === undefined
            ? undefined
            : tabs.get(tabKey(request.threadId, request.tabId));
        // An implicit tabId is the broker's remembered pick, which the user may have closed since.
        const tab =
          requested ??
          (targeted ? undefined : latestThreadTab(request.threadId, request.agentSessionId));
        // The tool icon only needs the URL. A busy renderer can hold up title and viewport reads.
        if ((input as { urlOnly?: boolean } | undefined)?.urlOnly === true) {
          tab?.control.assertOpen();
          return {
            url:
              tab && !privacy.isPrivate(tabKey(tab.threadId, tab.tabId)) ? statusUrlOf(tab) : null,
          };
        }
        return statusWithTitle(tab, request.agentSessionId, false, { request });
      }
      case "selectTab": {
        const selected =
          request.tabIdExplicit && request.tabId
            ? tabs.get(tabKey(request.threadId, request.tabId))
            : undefined;
        if (!selected?.control.isOpen)
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationTabNotFoundError",
            message: "Select a live tab from preview_status.",
          });
        return statusWithTitle(selected, request.agentSessionId);
      }
      case "open": {
        if (!request.agentSessionId)
          throw new BrowserControlInterrupted({
            message: "The agent session is missing. Reconnect the provider.",
          });
        const open = input as PreviewAutomationOpenInput;
        const url = open.url === undefined ? undefined : normalizePreviewUrl(open.url);
        const reuse = open.reuseExistingTab ?? true;
        const profileId = resolveOpenProfile(open.profileId);
        // A deliberate pick must survive ownership and profile checks or fail on that exact tab.
        const matches =
          reuse && !targeted
            ? [...tabs.values()].filter(
                (tab) =>
                  tab.threadId === request.threadId &&
                  tab.control.agentId === request.agentSessionId &&
                  (open.profileId === undefined || tab.profileId === profileId) &&
                  tab.control.isOpen,
              )
            : [];
        if (matches.length > 1)
          throw new BrowserControlInterrupted({
            message: "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
            reason: "tabRequired",
          });

        // A desktop reconnect temporarily disappears from the broker's live tabs.
        // Recover only this agent's own session, never a different agent's remembered tab.
        let reuseId = request.tabId;
        if (reuse && !targeted && matches.length === 0) {
          const { sessions } = await runPromise(
            manager.list({ threadId: ThreadId.make(request.threadId) }),
          );
          const owned = sessions.filter(
            (session) =>
              session.runtime === "server" &&
              session.automationOwner === request.agentSessionId &&
              (open.profileId === undefined || session.profileId === profileId),
          );
          if (owned.length > 1)
            throw new BrowserControlInterrupted({
              message: "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
              reason: "tabRequired",
            });
          reuseId = owned[0]?.tabId ?? reuseId;
        }
        const found =
          reuse && reuseId !== undefined
            ? await runPromise(
                findTab(request.threadId, reuseId, (snapshot) =>
                  // Only a tab the agent named or owns gets reused, so do not wait for another.
                  targeted ||
                  (snapshot.automationOwner === request.agentSessionId &&
                    (open.profileId === undefined || snapshot.profileId === profileId))
                    ? ensureTabUnlessStalled(snapshot)
                    : Promise.reject(new ServerBrowserTabNotFoundError(snapshot)),
                ).pipe(
                  Effect.catchTags({
                    ServerBrowserTabNotFoundError: () => Effect.void,
                    ServerBrowserLaunchError: (error) => Effect.fail(launchFailure(error.cause)),
                  }),
                ),
              )
            : undefined;
        const existing = targeted
          ? found
          : (matches[0] ??
            (found?.control.agentId === request.agentSessionId &&
            (open.profileId === undefined || found.profileId === profileId)
              ? found
              : undefined));
        if (existing && open.profileId !== undefined && existing.profileId !== profileId) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "Browser profile mismatch. Choose a matching tab or use reuseExistingTab=false.",
          });
        }
        if (reuse && targeted && !existing) {
          const { sessions } = await runPromise(
            manager.list({ threadId: ThreadId.make(request.threadId) }),
          );
          const desktop = sessions.some(
            (session) => session.tabId === request.tabId && session.runtime !== "server",
          );
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: desktop ? "PreviewAutomationExecutionError" : "PreviewAutomationTabNotFoundError",
            message: desktop
              ? "This tab belongs to the desktop runtime. This environment's server browser cannot control desktop tabs. Omit tabId to open a server tab instead."
              : "The requested server preview tab does not exist.",
          });
        }
        if (existing) {
          privacy.assertAgentMayUse(tabKey(existing.threadId, existing.tabId));
          await runPromise(handoff.claim(existing.control, request.agentSessionId));
          if (url && existing.control.agentCanActNow(request.agentSessionId))
            handoff.assertSeen(existing.control, request.agentSessionId);
        }
        const navigationTimeout = Math.min(request.timeoutMs, NAVIGATION_TIMEOUT_MS);
        if (!existing) closeIdleAgentTabs();
        const tab =
          existing ??
          (await runPromise(
            openTab(
              {
                threadId: request.threadId,
                ...(url ? { url } : {}),
                ...(profileId === undefined ? {} : { profileId }),
                runtime: "server",
                reveal: false,
                automationOwner: request.agentSessionId,
              },
              { reclaimIdleSlot: true },
            ),
          ));
        if (existing?.dialog)
          throw new BrowserControlInterrupted({
            message:
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            reason: "dialogPending",
          });
        return tab.control.agent(
          request.agentSessionId,
          async () => {
            // A new tab's first page may already show a dialog; report it.
            if (tab.dialog && existing)
              throw new BrowserControlInterrupted({
                message:
                  "A browser dialog is pending. Read preview_status and use preview_dialog first.",
                reason: "dialogPending",
              });
            let reloaded = false;
            if (existing) {
              claimUnownedTab(tab, request.agentSessionId!);
              if (url) reloaded = !!(await navigate(tab, url, "load", navigationTimeout));
            } else {
              // A failed open returns no tabId; a leftover hidden tab would block later reuse.
              await Promise.resolve(tab.initialNavigation)
                .then(async () => {
                  if (url && !tab.dialog) {
                    const loaded = settleOnAuth(tab, () =>
                      tab.page.waitForLoadState("load", { timeout: navigationTimeout }),
                    );
                    await ServerBrowserPage.orDialog(tab.page, loaded, Function.constVoid).catch(
                      Function.constVoid,
                    );
                  }
                  assertNavigationSucceeded(tab);
                })
                .catch(async (cause: unknown) => {
                  // Playwright rejects downloads too; their tab must survive to save the file.
                  if (cause instanceof Error && cause.message.includes("Download is starting")) {
                    throw cause;
                  }
                  if (privacy.isPrivate(tabKey(tab.threadId, tab.tabId))) throw cause;
                  await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
                  dropTab(tab, false);
                  throw cause;
                });
            }
            const reveal = open.open ?? open.show;
            if (reveal !== false) {
              const { offscreen } = await runPromise(
                manager.requestReveal({
                  threadId: tab.threadId,
                  tabId: tab.tabId,
                  force: reveal === true,
                }),
              );
              if (reveal === true && !isVisible(tab, true)) {
                const remainingMs = Math.max(0, deadlineMs - performance.now());
                const { promise, resolve } = Promise.withResolvers<void>();
                tab.onViewerActive = resolve;
                const viewer = Effect.promise(() => promise);
                if (tab.desktop === null) {
                  await runPromise(
                    Effect.timeoutOption(viewer, Math.min(REVEAL_VIEWER_WAIT_MS, remainingMs)),
                  );
                } else {
                  await runPromise(
                    Effect.raceAllFirst([
                      viewer,
                      offscreen.pipe(
                        Effect.andThen(() => (tab.viewers.size === 0 ? Effect.void : Effect.never)),
                      ),
                      desktopChannel.awaitShown(
                        tab,
                        Math.min(REVEAL_DESKTOP_SHOWN_WAIT_MS, remainingMs),
                      ),
                    ]),
                  );
                }
                tab.onViewerActive = null;
              }
            }
            return statusWithTitle(tab, request.agentSessionId, reveal === true, { reloaded });
          },
          deadlineMs,
          Boolean(existing && url),
        );
      }
      case "recordingStop": {
        const targeted = request.tabIdExplicit === true || request.tabIdSelected === true;
        if (
          !targeted &&
          [...tabs.values()].filter(
            (candidate) =>
              candidate.threadId === request.threadId &&
              candidate.control.agentId === request.agentSessionId,
          ).length > 1
        )
          throw new BrowserControlInterrupted({
            message:
              "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
            reason: "tabRequired",
          });
        // A start that came first joins its tab's queue before this stop looks for it.
        const earlierStarts = [...startsFindingTab].filter(
          (start) =>
            start.request.agentSessionId === request.agentSessionId &&
            (!targeted || start.request.tabId === request.tabId),
        );
        for (const start of earlierStarts) await start.found.catch(Function.constVoid);
        if (targeted && request.tabId !== undefined) {
          const named = tabs.get(tabKey(request.threadId, request.tabId));
          if (named !== undefined && !named.control.agentMayAct(request.agentSessionId ?? "")) {
            throw new BrowserControlInterrupted({
              message:
                "This tab belongs to another agent session. Pass your own tabId or call preview_open.",
              reason: "agentMismatch",
            });
          }
          if (!named || (!named.recording && named.pendingRecordingStarts === 0)) {
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: "PreviewAutomationRecordingNotActiveError",
              message: "No recording is active for this thread.",
            });
          }
          return named.control.agent(request.agentSessionId ?? "", () => stopRecording(named));
        }
        const recordings = [...tabs.values()].filter(
          (candidate) =>
            candidate.threadId === request.threadId &&
            candidate.control.agentMayAct(request.agentSessionId ?? "") &&
            (candidate.recording || candidate.pendingRecordingStarts > 0),
        );
        const targetTabId =
          request.tabId ?? latestThreadTab(request.threadId, request.agentSessionId)?.tabId;
        const tab =
          recordings.find((candidate) => candidate.tabId === targetTabId) ??
          (recordings.length === 1 ? recordings[0] : undefined);
        if (!tab) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationRecordingNotActiveError",
            message: "No recording is active for this thread.",
          });
        }
        // A stop cannot act twice (a retry finds no recording);
        // dropping a late one would leave capture running.
        return tab.control.agent(request.agentSessionId ?? "", () => stopRecording(tab));
      }
    }
    if (request.operation === "privateSignIn") {
      const source = await desktopSource(request);
      if (source) return openSignInCopy(source);
    }
    const found = requireTab(request);
    const start = { request, found };
    if (request.operation === "recordingStart") startsFindingTab.add(start);
    let tab: ServerTab;
    try {
      tab = await found;
    } finally {
      startsFindingTab.delete(start);
    }
    const agentSessionId = request.agentSessionId!;
    request[PreviewAutomationBroker.onEvaluationTarget]?.(tab.tabId);
    // Closing must unblock an action waiting on a dialog, without queueing behind it.
    if (request.operation === "close") {
      if (tab.control.agentId === null)
        throw new BrowserControlInterrupted({
          message: "This tab has no agent owner. Ask the user to close it in the browser panel.",
          reason: "unclaimedTab",
        });
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        });
      await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      dropTab(tab, false);
      return {};
    }
    // Not queued: a page that waits for HTTP sign-in is one a person is needed for.
    if (request.operation === "privateSignIn") {
      if (tab.desktop) {
        // The copy may need an idle tab's slot, which must not be this one's.
        tab.usedAt = Date.now();
        return openSignInCopy({
          key: tabKey(tab.threadId, tab.tabId),
          threadId: tab.threadId,
          tabId: tab.tabId,
          agentId: agentSessionId,
          profileId: tab.profileId,
          address: loadErrorOf(tab) ? null : tab.page.url(),
          remote: false,
        });
      }
      if (tab.control.handoffStatus.handoffOutcome === "unknown")
        handoff.assertSeen(tab.control, agentSessionId);
      await privacy.start(tabKey(tab.threadId, tab.tabId));
      await runPromise(
        manager.requestReveal({ threadId: tab.threadId, tabId: tab.tabId, force: true }),
      );
      return statusWithTitle(tab, agentSessionId, true);
    }

    // Waiting for a person's submission must leave the input and release queue free.
    if (
      request.operation === "waitFor" ||
      (READ_OPERATIONS.has(request.operation) && !tab.control.agentCanActNow(agentSessionId))
    ) {
      return tab.control.observe(async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted({
            message: "A browser dialog is pending. Read preview_status.",
            reason: "dialogPending",
          });
        return executeTabOperation(tab, request, deadlineMs, signal);
      });
    }
    if (!READ_OPERATIONS.has(request.operation)) {
      handoff.assertSeen(tab.control, agentSessionId);
      handoff.acted(tabKey(tab.threadId, tab.tabId));
    }
    const acting = tab.control.agent(
      agentSessionId,
      async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted({
            message:
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            reason: "dialogPending",
          });
        const generation = tab.control.generation;
        tab.agentOperating = !READ_OPERATIONS.has(request.operation);
        updateFileChooserInterception(tab);
        try {
          return await executeTabOperation(tab, request, deadlineMs, signal);
        } finally {
          tab.agentOperating = false;
          updateFileChooserInterception(tab);
          if (generation !== tab.control.generation) ServerBrowserPage.invalidateRefs(tab.page);
        }
      },
      deadlineMs,
      request.operation === "navigate",
    );
    if (request.operation !== "recordingStart") return acting;
    tab.pendingRecordingStarts += 1;
    return acting.finally(() => {
      tab.pendingRecordingStarts -= 1;
    });
  };

  const executeTabOperation = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    deadlineMs: number,
    signal: AbortSignal,
  ) => {
    // One deadline for the whole action. Time spent queued behind other work, or waiting for a page
    // that wakes up, counts against it.
    const timeoutMs = Math.max(1, Math.floor(deadlineMs - performance.now()));
    const input: unknown = { ...(request.input as object), timeoutMs };
    switch (request.operation) {
      case "navigate": {
        const navigateInput = request.input as PreviewAutomationNavigateInput;
        const reloaded = await recordAction(tab, "navigate", () =>
          navigate(
            tab,
            resolveNavigationUrl(navigateInput),
            navigateInput.readiness ?? "load",
            navigateInput.timeoutMs ?? request.timeoutMs,
            // When the request came in.
            deadlineMs - request.timeoutMs,
          ),
        );
        return statusWithTitle(
          tab,
          request.agentSessionId,
          PreviewAutomationBroker.explicitReveal in navigateInput,
          { reloaded },
        );
      }
      case "resize": {
        const setting = resolvePreviewViewport(input as PreviewAutomationResizeInput);
        const from = fixedViewportSize(tab.setting);
        const to = fixedViewportSize(setting);
        const drawn = tab.desktopResize.promise;
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        if (!tab.desktop) {
          return {
            tabId: tab.tabId,
            setting,
            viewport: tab.page.viewportSize() ?? UNATTACHED_FILL_VIEWPORT,
          };
        }
        const changed =
          tab.desktopResizeUndrawn || from?.width !== to?.width || from?.height !== to?.height;
        const remainingMs = () => Math.max(0, deadlineMs - performance.now());
        const within = <A>(promise: Promise<A>, ms: number) =>
          runPromise(
            Effect.promise(() => promise).pipe(
              Effect.timeoutOption(ms),
              Effect.map(Option.getOrNull),
            ),
          );
        // The desktop draws the new size after the session update; its page resize says it has.
        // Half the time left keeps room for the read, which runs even if nothing was drawn,
        // because a page can keep another size than the one asked for.
        let undrawn = false;
        if (changed) {
          // Electron resizes no hidden guest it does not paint; a pending capture makes the desktop paint it.
          let waiting = true;
          void (async () => {
            while (waiting && !tab.closing) {
              await tab.cdp.send("Page.captureScreenshot", DESKTOP_PAINT_CAPTURE);
            }
          })().catch(Function.constVoid);
          try {
            undrawn =
              (await within(
                drawn.then(() => true),
                Math.min(DESKTOP_RESIZE_WAIT_MS, remainingMs() / 2),
              )) === null;
          } finally {
            waiting = false;
          }
        }
        const changes = tab.desktopViewportChanges;
        const measured = await within(measureDesktopViewport(tab), remainingMs());
        // A window that does not paint, such as a minimized one, never draws the new size.
        // Fill asks for no size, so only a fixed one can be missed.
        tab.desktopResizeUndrawn =
          undrawn &&
          to !== null &&
          (measured?.width !== to.width || measured?.height !== to.height);
        if (tab.desktopResizeUndrawn) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "The desktop did not draw the page at the new size. Show or restore the T3 Code window and try again.",
          });
        }
        // Only a read after the draw, with no page resize or load during it, measures this resize.
        return {
          tabId: tab.tabId,
          setting,
          ...(measured && tab.desktopViewportChanges === changes ? { viewport: measured } : {}),
        };
      }
      case "saveDownload": {
        const { downloadId } = request.input as PreviewSaveDownloadInput;
        const download = tab.downloads.find(
          (candidate) => candidate.id === downloadId && !candidate.private,
        );
        if (download === undefined) throw tab.unfinishedDownloads.refusal(downloadId);
        return saveDownloadToThread({
          attachmentsDir: config.attachmentsDir,
          downloadsRoot,
          tabDir: downloadDir(tab),
          threadId: tab.threadId,
          download,
        });
      }
      case "setColorScheme": {
        const { colorScheme } = input as PreviewAutomationSetColorSchemeInput;
        const snapshot = await runPromise(
          manager.adjust({ threadId: tab.threadId, tabId: tab.tabId, colorScheme }),
        );
        await applyRendering(tab, snapshot);
        return { tabId: tab.tabId, colorScheme };
      }
      case "snapshot": {
        const snapshotInput = input as PreviewAutomationSnapshotInput | undefined;
        const rendering = {
          ...tab,
          renderScale: tab.desktop ? "display" : RENDER_SCALE,
          fullScreenshot: snapshotInput?.fullScreenshot,
        } as const;
        const observationGeneration = {
          control: tab.control.generation,
          navigation: tab.navigationGeneration,
        };
        const settledBefore = tabSettled(tab);
        const mutationGeneration = tab.submission.mutationGeneration;
        // Chromium's error document can echo the original URL in its title, text and pixels.
        const diagnosticsOnly =
          snapshotInput?.diagnosticsOnly === true || loadErrorOf(tab)?.url === "about:blank";
        const snapshot = diagnosticsOnly
          ? {
              url: statusUrlOf(tab) ?? "about:blank",
              title: "",
              loading: tab.loading,
              visibleText: "",
              accessibilityTree: "",
              consoleEntries: [...tab.consoleEntries],
              networkEntries: [...tab.networkEntries],
              actionTimeline: [...tab.actionTimeline],
              screenshot: { width: 0, height: 0 },
            }
          : await withScreencastsPaused<
              | PreviewAutomationSnapshot
              | PreviewAutomationSnapshotMetadata
              | PreviewAutomationSnapshotPixels
            >(tab, () =>
              snapshotInput?.pixelsRequired === false
                ? ServerBrowserPage.snapshotMetadata(rendering)
                : snapshotInput?.pageDetailsRequired === false
                  ? ServerBrowserPage.snapshotPixels(rendering)
                  : ServerBrowserPage.snapshot(rendering),
            );
        const loadError = loadErrorOf(tab);
        if (!("networkEntries" in snapshot))
          return loadError ? { ...snapshot, url: loadError.url, loadError } : snapshot;
        const key = tabKey(tab.threadId, tab.tabId);
        if (
          !diagnosticsOnly &&
          (tab.desktop || tab.openerTabId !== undefined) &&
          tab.navigationGeneration === 0 &&
          privacy.mayReadHistory(key)
        ) {
          const earlier = await ServerBrowserPage.earlierRequests(tab.page, tab.networkEntries);
          if (earlier && tab.navigationGeneration === 0 && privacy.mayReadHistory(key))
            tab.earlierRequests = earlier;
        }
        const networkEntries = [...tab.earlierRequests, ...snapshot.networkEntries].slice(
          -ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
        );
        const qualifiesForAction =
          !diagnosticsOnly &&
          !snapshot.loading &&
          settledBefore &&
          tabSettled(tab) &&
          mutationGeneration === tab.submission.mutationGeneration &&
          observationGeneration.control === tab.control.generation &&
          observationGeneration.navigation === tab.navigationGeneration;
        if (qualifiesForAction)
          handoff.saw(tab.control, request.agentSessionId, observationGeneration.control);
        return {
          ...snapshot,
          networkEntries,
          observationGeneration,
          qualifiesForAction,
          ...tab.control.handoffStatus,
          ...(snapshotInput?.failedNetworkOnly
            ? {
                networkEntries: networkEntries.filter(
                  (entry) => entry.failed || (entry.status !== null && entry.status >= 400),
                ),
              }
            : {}),
          ...(loadError ? { url: loadError.url, loadError, title: "" } : {}),
        };
      }
      case "click":
        await recordAction(tab, "click", () =>
          ServerBrowserPage.click(tab.page, input as PreviewAutomationClickInput, pointerFor(tab)),
        );
        return undefined;
      case "hover":
        return recordAction(tab, "hover", () =>
          ServerBrowserPage.hover(tab.page, input as PreviewAutomationHoverInput, pointerFor(tab)),
        );
      case "select":
        return recordAction(tab, "select", () =>
          ServerBrowserPage.select(tab.page, input as PreviewAutomationSelectInput),
        );
      case "drag":
        return recordAction(tab, "drag", () =>
          ServerBrowserPage.drag(tab.page, input as PreviewAutomationDragInput, pointerFor(tab)),
        );
      case "upload":
        return recordAction(tab, "upload", () =>
          uploadFiles(tab, input as PreviewAutomationUploadInput),
        );
      case "type":
        return recordAction(tab, "type", () =>
          ServerBrowserPage.type(tab.page, input as PreviewAutomationTypeInput),
        );
      case "press":
        return recordAction(tab, "press", () =>
          ServerBrowserPage.press(tab.page, input as PreviewAutomationPressInput, timeoutMs),
        );
      case "scroll":
        return recordAction(tab, "scroll", () =>
          ServerBrowserPage.scroll(tab.page, input as PreviewAutomationScrollInput, timeoutMs),
        );
      case "evaluate":
        return ServerBrowserPage.evaluate(
          tab.page,
          tab.cdp,
          input as PreviewAutomationEvaluateInput,
          timeoutMs,
        );
      case "waitFor": {
        const wait = input as PreviewAutomationWaitForInput;
        const key = tabKey(tab.threadId, tab.tabId);
        return ServerBrowserPage.waitFor(
          tab.page,
          wait,
          () => {
            tab.control.assertOpen();
            return (
              (!wait.settled || tabSettled(tab)) &&
              (wait.afterNavigationGeneration === undefined ||
                tab.navigationGeneration > wait.afterNavigationGeneration) &&
              (!wait.popup ||
                [...tabs.values()].some(
                  (other) =>
                    other.threadId === tab.threadId &&
                    other.openerTabId === tab.tabId &&
                    other.control.isOpen &&
                    !privacy.isPrivate(tabKey(other.threadId, other.tabId)),
                )) &&
              (!wait.download || tab.downloads.some((download) => !download.private))
            );
          },
          privacy.waitSignal(key),
        );
      }
      case "recordingStart": {
        claimUnownedTab(tab, request.agentSessionId!);
        const recording = await startRecording(tab, signal);
        return { tabId: tab.tabId, recording: true, startedAt: recording.startedAt };
      }
    }
  };

  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) => {
    let answer: unknown;
    const perform = Effect.tryPromise({
      try: async (signal) => {
        try {
          answer = await runOperation(request, performance.now() + request.timeoutMs, signal);
          return answer;
        } finally {
          markUsed(request);
        }
      },
      catch: ServerBrowserPage.toOperationError,
    });
    const outcome =
      request.operation === "recordingStart"
        ? perform.pipe(
            // Running out of time aborts the start's signal, so it cannot record later.
            Effect.timeoutOrElse({
              duration: request.timeoutMs,
              orElse: () =>
                answer === undefined
                  ? Effect.fail(
                      new ServerBrowserPage.ServerBrowserOperationError({
                        tag: "PreviewAutomationTimeoutError",
                        message: "The recording start timed out.",
                        detail: { reason: "The start was cancelled and will not record." },
                      }),
                    )
                  : Effect.succeed(answer),
            }),
          )
        : perform;
    return outcome.pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({
          ok: false as const,
          error: {
            _tag: error.tag,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        }),
      }),
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: SERVER_HOST_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );
  };

  const mirrorManagerEvent = (event: PreviewEvent) =>
    Effect.promise(async () => {
      if (event.type === "opened" && event.snapshot.runtime === "server") {
        const key = tabKey(event.snapshot.threadId, event.snapshot.tabId);
        if (event.snapshot.automationOwner === undefined || pendingTabs.has(key) || tabs.has(key))
          await ensureTab(event.snapshot).catch(Function.constVoid);
        return;
      }
      const key = tabKey(event.threadId, event.tabId);
      const tab = tabs.get(key);
      if (event.type === "closed") {
        handoff.forget(key);
        privacy.forget(key);
        signInCopies.forget(key);
      }
      if (event.type === "closed" && !tab && pendingTabs.has(key)) closedPendingTabs.add(key);
      if (!tab) return;
      if (event.type === "closed") {
        closedSessions.add(key);
        dropTab(tab, false);
        closedSessions.delete(key);
        return;
      }
      if (event.type === "resized") {
        const setting = event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT;
        // Desktop tabs record the setting at once, so status need not wait behind an agent action.
        if (tab.desktop) tab.setting = setting;
        // Each tab already serializes its settings. A busy tab must not delay other tab events.
        void tab.control
          .system(async () => {
            const applied = tab.desktop ? tab.desktopSetting : tab.setting;
            if (!viewportSettingsEqual(setting, applied)) await applySetting(tab, setting);
            await applyRendering(tab, event.snapshot);
            if (!tab.control.isOpen) return;
            const request = event.request;
            if (request?.clear === "cookies") await tab.cdp.send("Network.clearBrowserCookies");
            if (request?.clear === "cache") await tab.cdp.send("Network.clearBrowserCache");
            if (request?.hardReload) {
              tab.pendingInitialRequestUrl = null;
              await leaveBusyPage(tab, tab.cdp);
              await tab.cdp.send("Page.reload", { ignoreCache: true });
            }
          })
          .catch(() => {
            if (tab.control.isOpen)
              runFork(Effect.logWarning("server preview could not apply a tab setting"));
          });
      }
    });

  const reloadPage = async (tab: ServerTab) => {
    tab.pendingInitialRequestUrl = null;
    const crash = tab.crash;
    if (!crash) return settleOnAuth(tab, () => tab.page.reload(VIEWER_NAVIGATION_OPTIONS));
    const retry = tab.crashRetry;
    // A public reload or another operator must never replay a private target.
    const target =
      retry && (!retry.epoch || retry.epoch === privacy.epoch(tabKey(tab.threadId, tab.tabId)))
        ? retry.url
        : crash.url;
    await tab.page.goto(target, VIEWER_NAVIGATION_OPTIONS);
    // A successful commit can have no network request (e.g. about:blank).
    if (tab.crash === crash) {
      tab.crash = undefined;
      tab.crashRetry = undefined;
    }
  };

  const reload = Effect.fn("ServerBrowser.reload")(function* (input: PreviewAdjustInput) {
    const { threadId, tabId } = input;
    const tab = yield* findTab(threadId, tabId).pipe(
      Effect.catchTags({
        ServerBrowserLaunchError: () => Effect.fail(new PreviewControlRequiredError({ tabId })),
        ServerBrowserTabNotFoundError: () =>
          Effect.fail(new PreviewSessionLookupError({ threadId, tabId })),
      }),
    );
    const blocked = () => tab.control.controller !== null || tab.control.held;
    if (blocked()) return yield* new PreviewControlRequiredError({ tabId });
    const generation = tab.control.generation;
    yield* Effect.tryPromise({
      try: () =>
        tab.control.system(async () => {
          if (blocked() || tab.control.generation !== generation)
            throw new BrowserControlInterrupted();
          await reloadPage(tab);
        }),
      catch: () => new PreviewControlRequiredError({ tabId }),
    });
  });

  const releaseViewerInput = async (
    viewer: ViewerState,
    session: CDPSession,
    deadline?: number,
  ) => {
    // Bound each acknowledgement inside the control queue. A late reply must
    // never clear held input belonging to a retry or the next viewer.
    const acknowledge = async (sent: Promise<unknown>) => {
      if (deadline === undefined) return sent;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BrowserControlInterrupted()),
          Math.max(0, deadline - performance.now()),
        );
      });
      return Promise.race([sent, timeout]).finally(() => clearTimeout(timer));
    };
    for (const { key, code } of viewer.pressedKeys.values()) {
      await acknowledge(session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code }));
    }
    viewer.pressedKeys.clear();
    for (const [button, point] of viewer.pressedButtons) {
      await acknowledge(
        session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button,
          ...point,
          buttons: 0,
          clickCount: 1,
        }),
      );
    }
    viewer.pressedButtons.clear();
    const press = viewer.selectPress;
    viewer.selectPress = null;
    if (press) releaseSelectHandle(viewer, session, press);
    withdrawSelectMenu(viewer);
  };

  const releaseSelectHandle = (viewer: ViewerState, session: CDPSession, objectId: string) => {
    if (objectId === viewer.selectPress || objectId === viewer.selectMenu?.objectId) return;
    void session.send("Runtime.releaseObject", { objectId }).catch(Function.constVoid);
  };

  const withdrawSelectMenu = (viewer: ViewerState) => {
    const offer = viewer.selectMenu;
    if (!offer) return;
    viewer.selectMenu = null;
    viewer.push({ _tag: "selectMenuClosed", id: offer.id });
    releaseSelectHandle(viewer, offer.session, offer.objectId);
  };

  // Chromium draws a select's popup outside the page, where the screencast never sees it, and on
  // a desktop host it is a native menu CDP cannot dismiss, so the press must not open it.
  const guardSelectPress = async (session: CDPSession, x: number, y: number) => {
    const { result } = await session.send("Runtime.evaluate", {
      expression: `(${GUARD_SELECT_AT_POINT_SCRIPT})(${x}, ${y}, ${SELECT_MENU_OPTION_LIMIT})`,
    });
    return result.objectId ?? null;
  };

  // Offered after the release, so options a page adds or replaces on mousedown or click count.
  const offerSelectMenu = async (session: CDPSession, viewer: ViewerState, objectId: string) => {
    const described = await session
      .send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: OFFER_SELECT_MENU_SCRIPT,
        arguments: [{ value: SELECT_MENU_LABEL_LIMIT }, { value: SELECT_MENU_OPTION_LIMIT }],
        returnByValue: true,
      })
      .catch(() => null);
    const menu = described?.result.value as Omit<
      Extract<ServerBrowserViewerOutput, { _tag: "selectMenu" }>,
      "_tag" | "id"
    > | null;
    if (!menu) return;
    const previous = viewer.selectMenu;
    viewer.selectMenu = { id: NodeCrypto.randomUUID(), objectId, session };
    if (previous) releaseSelectHandle(viewer, previous.session, previous.objectId);
    viewer.push({ _tag: "selectMenu", id: viewer.selectMenu.id, ...menu });
  };

  const dispatchViewerInput = async (
    tab: ServerTab,
    session: CDPSession,
    viewer: ViewerState,
    raw: unknown,
  ) => {
    const message = asRecord(raw);
    if (!message) return;
    const modifiers = modifiersOf(message);
    if (
      ["key", "wheel", "navigate", "history", "reload", "stopLoading", "selectMenu"].includes(
        String(message.type),
      ) ||
      (message.type === "mouse" && message.action !== "move") ||
      (message.type === "text" && typeof message.text === "string" && message.text.length > 0)
    )
      tab.submission.dispatched();
    switch (message.type) {
      case "mouse": {
        const action = message.action;
        const left = message.button === "left";
        if (left && action === "down") {
          const stale = viewer.selectPress;
          viewer.selectPress = null;
          if (stale) releaseSelectHandle(viewer, session, stale);
          if (!tab.dialog) {
            viewer.selectPress = await guardSelectPress(
              session,
              num(message.x),
              num(message.y),
            ).catch(() => null);
          }
        }
        const guarded = left && action === "down" ? viewer.selectPress : null;
        const type =
          action === "down" ? "mousePressed" : action === "up" ? "mouseReleased" : "mouseMoved";
        const button = ["none", "left", "middle", "right"].includes(String(message.button))
          ? (message.button as "none" | "left" | "middle" | "right")
          : "none";
        try {
          await session.send("Input.dispatchMouseEvent", {
            type,
            x: num(message.x),
            y: num(message.y),
            button,
            buttons: num(message.buttons),
            clickCount: num(message.clickCount, type === "mouseMoved" ? 0 : 1),
            modifiers,
          });
        } finally {
          if (guarded) {
            await session
              .send("Runtime.callFunctionOn", {
                objectId: guarded,
                functionDeclaration: "function () { this.stop(); }",
              })
              .catch(Function.constVoid);
          }
        }
        if (button !== "none") {
          if (action === "down")
            viewer.pressedButtons.set(button, { x: num(message.x), y: num(message.y) });
          else if (action === "up") viewer.pressedButtons.delete(button);
        }
        const press = left && action === "up" ? viewer.selectPress : null;
        if (press) {
          viewer.selectPress = null;
          await offerSelectMenu(session, viewer, press);
          releaseSelectHandle(viewer, session, press);
        }
        return;
      }
      case "wheel":
        viewer.scrolledAt = Date.now();
        // The offered options sit where the select was; a scroll moves it away from them.
        withdrawSelectMenu(viewer);
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: num(message.x),
          y: num(message.y),
          deltaX: num(message.deltaX),
          deltaY: num(message.deltaY),
          modifiers,
        });
        return;
      case "key": {
        const key = typeof message.key === "string" ? message.key : "";
        const code = typeof message.code === "string" ? message.code : "";
        const text = typeof message.text === "string" ? message.text : undefined;
        if (message.action === "up") {
          await session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers });
          viewer.pressedKeys.delete(code || key);
          return;
        }
        const command = editingCommand(key, modifiers);
        const copying =
          !tab.desktop &&
          (command?.commands[0] === "copy" ||
            command?.commands[0] === "cut" ||
            (key === "Delete" && modifiers === 8));

        // Copy keys get disjoint millisecond windows so each frame's copy belongs to one key.
        if (copying)
          while (Date.now() <= tab.copyKeyedUntil) await sleepUntil(tab.copyKeyedUntil + 1);
        const since = Date.now();
        await session.send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          modifiers,
          ...(text ? { text, unmodifiedText: text } : {}),
          ...command,
          windowsVirtualKeyCode: num(
            message.keyCode,
            key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
          ),
        });
        viewer.pressedKeys.set(code || key, { key, code });
        if (!copying) return;
        const until = Date.now();
        tab.copyKeyedUntil = until;
        // A busy frame answers late; its read must not hold later input.
        const read = tab.copyReads.then(async () => {
          const copied = await takeCopiedText(tab, since, until);
          if (copied) viewer.push({ _tag: "clipboard", text: copied });
        });
        tab.copyReads = read;
        return () => read;
      }
      case "text":
        if (typeof message.text === "string" && message.text.length > 0) {
          await session.send("Input.insertText", { text: graphemePrefix(message.text, 10_000) });
        }
        return;
      case "resize": {
        const width = Math.min(Math.round(num(message.width)), 3840);
        const height = Math.min(Math.round(num(message.height)), 2160);
        if (width < 100 || height < 100) return;
        viewer.requestedSize = { width, height, order: ++viewerResizeOrder };
        if (tab.setting._tag !== "fill") return;
        if (tab.desktop) {
          offerViewerSize(tab, { width, height });
          return;
        }
        const current = tab.page.viewportSize();
        if (current?.width === width && current.height === height) return;
        await tab.page.setViewportSize({ width, height });
        if (tab.zoomFactor !== 1 || contexts.drawsWindowAfterResize?.(tab.page.context()))
          await applyZoom(tab);
        await broadcastViewport(tab);
        return;
      }
      case "viewport": {
        const setting = decodeViewportSetting(message.setting);
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return;
      }
      // A stalled navigation must not block a corrected URL or further viewer input; only the
      // bounded wait for a page script that never yields comes first.
      case "navigate":
        if (typeof message.url === "string") {
          const url = normalizePreviewUrl(message.url);
          tab.pendingInitialRequestUrl = null;
          await leaveBusyPage(tab, session);
          tab.control.trackUntilHandoff(
            settleOnAuth(tab, () => tab.page.goto(url, VIEWER_NAVIGATION_OPTIONS)),
          );
        }
        return;
      case "history":
        if (
          num(message.delta) < 0 &&
          !canGoBack(await tab.cdp.send("Page.getNavigationHistory").catch(() => null))
        )
          return;
        tab.pendingInitialRequestUrl = null;
        await leaveBusyPage(tab, session);
        tab.control.trackUntilHandoff(
          settleOnAuth(tab, () =>
            num(message.delta) < 0
              ? tab.page.goBack(VIEWER_NAVIGATION_OPTIONS)
              : tab.page.goForward(VIEWER_NAVIGATION_OPTIONS),
          ),
        );
        return;
      case "stopLoading": {
        const generation = tab.navigationGeneration;
        tab.stoppedGeneration = generation;
        await session.send("Page.stopLoading");
        // Stopping a committed document need not emit Playwright's load or requestfailed events.
        settleStoppedNavigation(tab, generation);
        return;
      }
      case "reload":
        tab.pendingInitialRequestUrl = null;
        if (tab.crash) {
          tab.control.trackUntilHandoff(reloadPage(tab));
          return;
        }
        await leaveBusyPage(tab, session);
        if (message.ignoreCache === true) {
          await session.send("Page.reload", { ignoreCache: true });
          return;
        }
        tab.control.trackUntilHandoff(reloadPage(tab));
        return;
      case "selectMenu": {
        const offer = viewer.selectMenu;
        if (!offer || message.id !== offer.id || typeof message.index !== "number") return;
        viewer.selectMenu = null;
        await session
          .send("Runtime.callFunctionOn", {
            objectId: offer.objectId,
            functionDeclaration: CHOOSE_SELECT_OPTION_SCRIPT,
            arguments: [{ value: message.index }],
            userGesture: true,
          })
          .catch(Function.constVoid);
        releaseSelectHandle(viewer, session, offer.objectId);
        return;
      }
      case "probe": {
        const x = num(message.x);
        const y = num(message.y);
        const result = await session.send("Runtime.evaluate", {
          expression: `(${EDITABLE_AT_POINT_SCRIPT})(${x}, ${y})`,
          returnByValue: true,
        });
        viewer.push({ _tag: "probe", x, y, editable: result.result.value === true });
        return;
      }
    }
  };

  const attachViewer: ServerBrowser["Service"]["attachViewer"] = Effect.fn(
    "ServerBrowser.attachViewer",
  )(function* (input) {
    const tab = yield* findTab(input.threadId, input.tabId);
    const key = tabKey(tab.threadId, tab.tabId);
    const viewerSessionId = input.viewerSessionId ?? "";
    // Forgetting a closed family's privacy must never release a queued frame to a former viewer.
    const mayView = () => !tab.closing && privacy.mayView(key, viewerSessionId);
    const output = yield* Queue.make<ServerBrowserViewerOutput>({
      capacity: VIEWER_OUTPUT_LIMIT,
      strategy: "dropping",
    });
    const session = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const session = await untilEnded(tab, tab.page.context().newCDPSession(tab.page));
          if (!session) throw new Error("The preview tab closed.");
          return session;
        },
        catch: (cause) =>
          tab.ended === "gone"
            ? new ServerBrowserTabNotFoundError({ threadId: input.threadId, tabId: input.tabId })
            : new ServerBrowserLaunchError({ cause }),
      }),
      (session) =>
        Effect.promise(async () => {
          // A disappearing guest can leave either cleanup command unanswered.
          if (!tab.closing && !tab.page.isClosed()) {
            await settleScreencasts([
              session.send("Page.stopScreencast").catch(Function.constVoid),
            ]);
          }
          await settleScreencasts([session.detach().catch(Function.constVoid)]);
        }),
    );
    const quality = Math.min(100, Math.max(1, Math.round(input.quality)));
    // Chromium may drop the final frame during a burst; send a still when it settles.
    let framesInFlight = 0;
    let nextAckAt = 0;
    const ackTurn = () => {
      const ackAt = Math.max(Date.now(), nextAckAt);
      nextAckAt = ackAt + SCREENCAST_ACK_INTERVAL_MS;
      return sleepUntil(ackAt);
    };
    let mayHaveDropped = false;
    let motion = false;
    const recentFrames: Array<number> = [];
    let lastFrameData: Buffer | null = null;
    let lastFrame: SentFrame | null = null;
    let receivedFrame: SentFrame | null = null;
    const drawsWindow = contexts.drawsWindowAfterResize?.(tab.page.context());
    // A plain page can draw the same bytes at two sizes; the viewer still needs the second.
    const isDuplicateFrame = (data: Buffer, size: PageSize | null) =>
      data.byteLength > 0 &&
      lastFrameData !== null &&
      !sizesDiffer(size, lastFrame?.size) &&
      data.equals(lastFrameData);
    let screencastParams = Promise.resolve();
    let screencastScale = 1;
    let streamPaused = input.paused === true;
    let streamGeneration = 0;
    let privacyGeneration = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let viewerClosed = false;
    let liveFrameGeneration = 0;
    let maxWidth = Math.max(1, Math.round(input.maxWidth));
    let maxHeight = Math.max(1, Math.round(input.maxHeight));
    const startScreencast = (scale: number) => {
      screencastScale = scale;
      screencastParams = screencastParams.then(async () => {
        if (!mayView() || tab.capturing > 0 || streamPaused || viewerClosed) return;
        await session.send("Page.stopScreencast").catch(Function.constVoid);
        if (!mayView() || tab.capturing > 0 || streamPaused || viewerClosed) return;
        await session
          .send("Page.startScreencast", {
            format: "jpeg",
            quality: screencastScale < 1 ? Math.min(quality, SCREENCAST_MOTION_QUALITY) : quality,
            maxWidth: Math.max(1, Math.round(maxWidth * screencastScale)),
            maxHeight: Math.max(1, Math.round(maxHeight * screencastScale)),
          })
          .catch(Function.constVoid);
      });
      return screencastParams;
    };
    const pushFrame = (data: Buffer, size: PageSize | null, ack: Effect.Effect<void>) => {
      if (!mayView() || isDuplicateFrame(data, size)) {
        runFork(ack);
        return "duplicate" as const;
      }
      const generation = privacyGeneration;
      const isCurrent = () => generation === privacyGeneration && mayView();
      const sent = { size, resized: sizesDiffer(size, lastFrame?.size) };
      const onReceived = () => {
        if (!isCurrent()) return;
        receivedFrame = sent;
        checkPictureSize();
      };
      if (Queue.offerUnsafe(output, { _tag: "frame", data, ack, onReceived, isCurrent })) {
        if (data.byteLength > 0) lastFrameData = data;
        lastFrame = sent;
        return "queued" as const;
      }
      runFork(ack);
      return "dropped" as const;
    };
    const scheduleSettle = () => {
      if (viewerClosed || streamPaused) return;
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (viewerClosed || streamPaused || (!motion && !mayHaveDropped)) return;
        mayHaveDropped = false;
        if (motion) {
          motion = false;
          recentFrames.length = 0;
          void startScreencast(1);
        }
        void pushStill(true);
      }, SCREENCAST_SETTLE_MS);
    };
    const pushStill = async (crispRecovery: boolean) => {
      const requestedGeneration = liveFrameGeneration;
      const requestedStreamGeneration = streamGeneration;
      let captureGeneration = requestedGeneration;
      let size: PageSize | null = null;
      const data = await withCaptureLock(tab, () => {
        if (
          !mayView() ||
          viewerClosed ||
          streamPaused ||
          streamGeneration !== requestedStreamGeneration ||
          (!crispRecovery && liveFrameGeneration !== requestedGeneration)
        ) {
          return Promise.resolve(null);
        }
        captureGeneration = liveFrameGeneration;
        size = tab.announcedSize;
        return ServerBrowserPage.captureViewport(session, {
          format: "jpeg",
          quality,
          timeoutMs: VIEWER_STILL_TIMEOUT_MS,
          ...(tab.dialog === null ? { maxWidth, maxHeight } : {}),
        });
      }).catch(() => null);
      if (viewerClosed || streamPaused || streamGeneration !== requestedStreamGeneration || !data) {
        return;
      }
      if (liveFrameGeneration !== captureGeneration) {
        if (crispRecovery) {
          if (settleTimer !== null) {
            mayHaveDropped = true;
          } else {
            void pushStill(true);
          }
        }
        return;
      }
      if (
        pushFrame(Buffer.from(data, "base64"), size, Effect.void) === "dropped" &&
        !crispRecovery
      ) {
        mayHaveDropped = true;
        scheduleSettle();
      }
    };
    let releasing: Promise<void> | undefined;
    const finishInput = async (deadline?: number) => {
      await releaseViewerInput(viewer, session, deadline);
      const resized = viewer.requestedSize !== null;
      viewer.requestedSize = null;
      if (tab.closing) return;
      if (tab.desktop || (resized && tab.setting._tag === "fill")) await dropViewerSize(tab);
    };
    let hidden = !mayView();
    const refusedButtons = new Set<unknown>();
    let recovering: { size: PageSize | null; generation: number } | null = null;
    let repairedSize: PageSize | null = null;
    const recoverPicture = async (size: PageSize | null, generation: number) => {
      if (!drawsWindow) return pushStill(true);
      // Full Chrome can draw its window instead of the page even after accepting the new metrics.
      // Let the resize and any overlapping capture settle, then reassert this announcement once.
      if (!size || size === repairedSize) return;
      const current = () =>
        !viewerClosed &&
        !streamPaused &&
        mayView() &&
        tab.control.acceptsInput(viewer.id) &&
        generation === streamGeneration &&
        size === tab.announcedSize &&
        !sizesDiffer(size, currentPageSize(tab));
      await sleepUntil(Date.now() + SCREENCAST_SETTLE_MS);
      await tab.captureLock;
      if (
        !current() ||
        !sizesDiffer(receivedFrame?.size, size) ||
        !sizesDiffer(lastFrame?.size, size)
      )
        return;
      repairedSize = size;
      await applyZoom(tab);
      if (current()) await pushStill(false);
    };
    const requestRecovery = () => {
      // A drag can settle on a new size while the previous repair is still waiting.
      const size = tab.announcedSize;
      if (
        recovering &&
        (!drawsWindow || (recovering.generation === streamGeneration && recovering.size === size))
      )
        return;
      const attempt = { size, generation: streamGeneration };
      recovering = attempt;
      void recoverPicture(attempt.size, attempt.generation)
        .catch(Function.constVoid)
        .finally(() => {
          if (recovering === attempt) recovering = null;
        });
    };
    // The picture and control can arrive in either order. Only the controller repairs the tab.
    const checkPictureSize = () => {
      if (
        drawsWindow &&
        sizesDiffer(receivedFrame?.size, tab.announcedSize) &&
        tab.control.acceptsInput(viewer.id)
      ) {
        requestRecovery();
      }
    };
    // A press aimed at a picture of another page size would land on something else. Its release
    // is refused with it, and moves and scrolls still pass, since they can make the page repaint.
    const refusesPress = (message: Record<string, unknown>, aimedAt: SentFrame | null) => {
      if (message.type !== "mouse") return false;
      if (message.action === "up") return refusedButtons.delete(message.button);
      if (message.action !== "down") return false;
      const current = currentPageSize(tab);
      // Chromium can draw the old content once at the new size, then always draws again.
      const transitional = aimedAt?.resized === true && aimedAt !== lastFrame;
      if (!transitional && !sizesDiffer(aimedAt?.size, current)) {
        refusedButtons.delete(message.button);
        return false;
      }
      refusedButtons.add(message.button);
      // Chromium can draw no frame after a resize, and an idle page never sends another.
      if (sizesDiffer(lastFrame?.size, current)) requestRecovery();
      return true;
    };
    const viewer: ViewerState = {
      sessionId: viewerSessionId,
      privacyChanged: () => {
        privacyGeneration++;
        streamGeneration++;
        lastFrameData = null;
        lastFrame = null;
        receivedFrame = null;
        if (hidden === !mayView()) {
          if (!hidden && !streamPaused) void pushStill(false);
          return;
        }
        hidden = !mayView();
        if (hidden) {
          const dropped = runSyncExit(Queue.clear(output));
          if (dropped._tag === "Success")
            for (const item of dropped.value) if (item._tag === "frame") runFork(item.ack);
          void viewer.pause();
        } else {
          // The initial viewport was withheld while hidden. Queue it before resuming frames.
          const size = currentPageSize(tab) ?? tab.announcedSize;
          if (size) viewer.push({ _tag: "viewport", ...size });
          if (!streamPaused) void viewer.resume().then(() => pushStill(false));
        }
      },
      sequence: new ViewerInputSequence(),
      id: NodeCrypto.randomUUID(),
      canOperate: input.canOperate,
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      selectPress: null,
      selectMenu: null,
      push: (next) => {
        if (!mayView()) {
          if (next._tag === "control")
            next = {
              ...next,
              canOperate: input.canOperate && privacy.mayClaim(key, viewerSessionId),
              dialog: null,
            };
          else if (next._tag !== "gone" && next._tag !== "reconnect") {
            if (next._tag === "frame") runFork(next.ack);
            return;
          }
        }
        // Dropped frames must still release Chromium.
        if (Queue.offerUnsafe(output, next)) return;
        if (next._tag === "frame") {
          runFork(next.ack);
          if (!viewerClosed && !streamPaused) {
            mayHaveDropped = true;
            if (settleTimer === null) scheduleSettle();
          }
        }
        // State a stalled viewer cannot miss compacts its backlog. It runs
        // synchronously so an older compaction can never land after a newer one.
        else if (
          [
            "gone",
            "reconnect",
            "control",
            "viewport",
            "fileChooser",
            "selectMenu",
            "selectMenuClosed",
          ].includes(next._tag)
        ) {
          const dropped = runSyncExit(Queue.clear(output));
          if (dropped._tag === "Failure") return;
          const items = [...dropped.value, next];
          // Without its latest size and control the viewer cannot map input at all.
          const state = (["control", "viewport"] as const).flatMap(
            (tag) => items.findLast((item) => item._tag === tag) ?? [],
          );
          // Everything else is one-time; if it no longer fits, the oldest goes first.
          const rest = items.filter(
            (item) => item._tag !== "frame" && item._tag !== "control" && item._tag !== "viewport",
          );
          for (const item of [...rest.slice(state.length - VIEWER_OUTPUT_LIMIT), ...state])
            Queue.offerUnsafe(output, item);
          let droppedFrame = false;
          for (const item of dropped.value) {
            if (item._tag === "frame") {
              droppedFrame = true;
              lastFrameData = null;
              runFork(item.ack);
            }
          }
          if (droppedFrame && !viewerClosed && !streamPaused) {
            mayHaveDropped = true;
            if (settleTimer === null) scheduleSettle();
          }
        }
      },
      pause: () => {
        screencastParams = screencastParams.then(() =>
          session.send("Page.stopScreencast").then(Function.constVoid, Function.constVoid),
        );
        return screencastParams;
      },
      resume: () => startScreencast(screencastScale),
      release: async () => {
        if (releasing) return releasing;
        // A release with no interaction has no submission to wait for. Keep
        // a stalled viewer’s compacted state to one final control frame.
        const changed = () => {
          if (tab.submission.interacted || viewer.sequence.last > 0) broadcastControl(tab);
        };
        const release = tab.control.release(
          viewer.id,
          async (signal, deadline) => {
            const privateRelease = privacy.owns(key, viewerSessionId);
            await finishInput(privateRelease ? deadline : undefined);
            const outcome = await tab.submission.settle(
              () => !tab.dialog && (privateRelease ? tab.privateNavigation.pending : tab.loading),
              signal,
              deadline,
            );
            // Throw before SessionControl transfers ownership. Ordinary releases can report uncertainty.
            privacy.assertInputComplete(tabKey(tab.threadId, tab.tabId));
            return viewer.sequence.dropped || tab.crash || tab.loadError ? "unknown" : outcome;
          },
          changed,
          // Stop provisional requests after queued typing and before waiting for
          // their completion. Otherwise a delayed redirect can win that wait.
          privacy.owns(key, viewerSessionId)
            ? async () => {
                if (tab.dialog) throw new BrowserControlInterrupted();
                const stopped = await withinStatusDeadline(
                  tab.privateNavigation.stopPending().then(() => true),
                  () => false,
                );
                if (!stopped) throw new BrowserControlInterrupted();
              }
            : undefined,
        );
        releasing = release;
        changed();
        try {
          await release;
        } finally {
          if (releasing === release) releasing = undefined;
          broadcastControl(tab);
        }
      },
      paused: streamPaused,
      scrolledAt: 0,
      requestedSize: null,
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        tab.viewers.add(viewer);
        if (tab.ended) viewer.push({ _tag: tab.ended });
        syncPainting(tab);
        if (!viewer.paused) tab.onViewerActive?.();
        reportLiveTabs();
      }),
      () =>
        Effect.promise(async () => {
          viewer.sequence.close();
          // A socket closed just after Release must not revoke that drain.
          if (releasing) await releasing.catch(Function.constVoid);
          tab.viewers.delete(viewer);
          markWatched(tab);
          const hold =
            tab.submission.interacted && !privacy.isPrivate(tabKey(tab.threadId, tab.tabId));
          const leaving = tab.control
            .disconnect(viewer.id, finishInput, hold ? () => broadcastControl(tab) : undefined)
            .catch(Function.constVoid);
          // This cleanup waits for the answer, so the viewers who can give it hear first.
          if (tab.dialog) {
            broadcastControl(tab);
            reportLiveTabs();
          }
          await leaving;
          syncPainting(tab);
          broadcastControl(tab);
          reportLiveTabs();
        }),
    );
    if (
      input.canOperate &&
      mayView() &&
      handoff.takesControlOnAttach(tabKey(tab.threadId, tab.tabId), tab.control)
    ) {
      tab.submission.reset();
      // A tab that closes first refuses control; the viewer still attaches to hear that it ended.
      yield* Effect.promise(() =>
        untilEnded(tab, settleOnDialog(tab, tab.control.take(viewer.id).catch(Function.constVoid))),
      );
    }
    broadcastControl(tab);
    pushFileChooser(tab);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        viewerClosed = true;
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = null;
      }),
    );
    session.on("Page.screencastFrame", (frame) => {
      if (!mayView() || viewerClosed || streamPaused) {
        void session
          .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
          .catch(Function.constVoid);
        return;
      }
      const hadInFlight = framesInFlight > 0;
      framesInFlight += 1;
      const data = Buffer.from(frame.data, "base64");
      const { deviceWidth, deviceHeight } = frame.metadata;
      // A desktop's metadata ignores its page zoom, so its frames take the size last measured.
      const size = tab.desktop
        ? currentPageSize(tab)
        : deviceWidth && deviceHeight
          ? { width: deviceWidth, height: deviceHeight }
          : null;
      const ack = Effect.promise(() =>
        ackTurn().then(() => {
          framesInFlight -= 1;
          return session
            .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
            .catch(Function.constVoid);
        }),
      );
      liveFrameGeneration += 1;
      // Set before the duplicate return: Chromium may drop the changed frame behind a duplicate.
      if (hadInFlight) mayHaveDropped = true;
      if (isDuplicateFrame(data, size)) {
        runFork(ack);
        if (!motion || settleTimer === null) scheduleSettle();
        return;
      }
      const arrivedAt = Date.now();
      recentFrames.push(arrivedAt);
      while (recentFrames[0]! < arrivedAt - SCREENCAST_MOTION_WINDOW_MS) recentFrames.shift();
      if (!motion && recentFrames.length >= SCREENCAST_MOTION_FRAMES) {
        motion = true;
        void startScreencast(0.5);
      } else if (
        motion &&
        recentFrames.length <= 2 &&
        arrivedAt - viewer.scrolledAt > SCREENCAST_SETTLE_MS
      ) {
        motion = false;
        // The arriving frame is still downscaled; ensure settle sends a crisp still if idle.
        mayHaveDropped = true;
        recentFrames.length = 0;
        void startScreencast(1);
      }
      if (pushFrame(data, size, ack) === "dropped") mayHaveDropped = true;
      scheduleSettle();
    });
    void broadcastViewport(tab).catch(Function.constVoid);
    if (!streamPaused) {
      const generationBeforeStart = liveFrameGeneration;
      yield* Effect.promise(() => untilEnded(tab, startScreencast(1)));
      // An idle page does not repaint for a new screencast, so the viewer
      // starts from a still unless a live frame beat it.
      if (!viewerClosed && !streamPaused && liveFrameGeneration === generationBeforeStart) {
        yield* Effect.forkScoped(Effect.promise(() => pushStill(false)));
      }
    }
    const setPaused: ServerBrowserViewer["setPaused"] = Effect.fn("ServerBrowser.setPaused")(
      (paused: boolean) =>
        Effect.promise(async () => {
          if (viewerClosed || streamPaused === paused) return;
          streamPaused = paused;
          viewer.paused = paused;
          syncPainting(tab);
          if (!paused) tab.onViewerActive?.();
          streamGeneration += 1;
          const currentStreamGeneration = streamGeneration;
          if (paused) {
            if (settleTimer !== null) {
              clearTimeout(settleTimer);
              settleTimer = null;
            }
            motion = false;
            mayHaveDropped = false;
            recentFrames.length = 0;
            screencastScale = 1;
            lastFrameData = null;
            const stopping = viewer.pause();
            const releasing =
              tab.control.controller === viewer.id
                ? tab.control
                    .human(viewer.id, () => releaseViewerInput(viewer, session))
                    .catch(Function.constVoid)
                : Promise.resolve();
            await Promise.all([stopping, releasing]);
            return;
          }
          lastFrameData = null;
          const generationBeforeStart = liveFrameGeneration;
          await startScreencast(1);
          if (
            !viewerClosed &&
            !streamPaused &&
            streamGeneration === currentStreamGeneration &&
            liveFrameGeneration === generationBeforeStart
          ) {
            void pushStill(false);
          }
        }),
    );
    const setFrameCap: ServerBrowserViewer["setFrameCap"] = Effect.fn("ServerBrowser.setFrameCap")(
      (nextWidth: number, nextHeight: number) =>
        Effect.promise(async () => {
          nextWidth = Math.max(1, Math.round(nextWidth));
          nextHeight = Math.max(1, Math.round(nextHeight));
          if (viewerClosed || (nextWidth === maxWidth && nextHeight === maxHeight)) return;
          maxWidth = nextWidth;
          maxHeight = nextHeight;
          if (streamPaused) return;
          const currentStreamGeneration = streamGeneration;
          const generationBeforeStart = liveFrameGeneration;
          await startScreencast(screencastScale);
          if (
            !viewerClosed &&
            !streamPaused &&
            streamGeneration === currentStreamGeneration &&
            liveFrameGeneration === generationBeforeStart
          ) {
            void pushStill(false);
          }
        }),
    );
    const enqueueInput = async (raw: unknown) => {
      // Read before the input queues, while it is still the picture the viewer aimed at.
      const aimedAt = receivedFrame;
      if (!viewer.canOperate || !privacy.mayClaim(key, viewerSessionId)) return;
      const message = asRecord(raw);
      if (!message || (!mayView() && message.type !== "takeControl")) return;
      // Capture admission before the first await. An accepted dispatch can fail during Release.
      const accepting = tab.control.acceptsInput(viewer.id);
      let admitted = false;
      const ending = message.type === "releaseControl" || message.type === "endPrivateSignIn";
      try {
        if (message.seq !== undefined) {
          const before = viewer.sequence.dropped;
          if (typeof message.seq !== "number" || !viewer.sequence.received(message.seq))
            throw new BrowserControlInterrupted();
          if (accepting && viewer.sequence.dropped > before) {
            tab.droppedInputs += viewer.sequence.dropped - before;
            privacy.inputDropped(key);
          }
        }
        if (message.type === "takeControl") {
          if (tab.control.controller !== null && tab.control.controller !== viewer.id)
            throw new BrowserControlInterrupted();
          privacy.claim(key, viewerSessionId);
          if (tab.control.controller === null) tab.submission.reset();
          const taking = tab.control.take(viewer.id);
          broadcastControl(tab);
          await taking;
          checkPictureSize();
          pushFileChooser(tab);
        } else if (message.type === "cancelRelease") {
          if (tab.control.cancelRelease(viewer.id)) releasing = undefined;
          broadcastControl(tab);
        } else if (ending) {
          if (tab.control.controller !== viewer.id) throw new BrowserControlInterrupted();
          // Clients that do not know private sign-in end it with their release button.
          if (privacy.isPrivate(key)) {
            const notice = await endPrivateSignIn(
              key,
              viewerSessionId,
              typeof message.releaseWarningId === "string" ? message.releaseWarningId : undefined,
            );
            if (notice) broadcastControl(tab, { sessionId: viewerSessionId, ...notice });
          } else if (message.type === "releaseControl") await viewer.release();
        } else if (
          message.type === "dialog" &&
          tab.control.controller === viewer.id &&
          typeof message.accept === "boolean"
        ) {
          admitted = true;
          tab.submission.dispatched();
          await resolveDialog(tab, {
            accept: message.accept,
            ...(typeof message.dialogId === "string" ? { dialogId: message.dialogId } : {}),
            ...(typeof message.promptText === "string" ? { promptText: message.promptText } : {}),
            ...(typeof message.authChallengeId === "string"
              ? { authChallengeId: message.authChallengeId }
              : {}),
            ...(typeof message.username === "string" ? { username: message.username } : {}),
            ...(typeof message.password === "string" ? { password: message.password } : {}),
          });
        } else if (accepting) {
          admitted = true;
          const dispatch = async (input: Record<string, unknown>) => {
            await dispatchViewerInput(tab, session, viewer, input);
          };
          if (
            message.type === "mouse" &&
            message.action === "move" &&
            message.button === "none" &&
            message.buttons === 0
          ) {
            await tab.control.humanLatest(
              viewer.id,
              `hover:${modifiersOf(message)}`,
              message,
              dispatch,
            );
          } else if (message.type === "wheel") {
            // A reversal stays separate so scrolling clamped at an edge behaves as if unmerged.
            await tab.control.humanLatest(
              viewer.id,
              `wheel:${num(message.x)}:${num(message.y)}:${modifiersOf(message)}:${Math.sign(num(message.deltaX))}:${Math.sign(num(message.deltaY))}`,
              message,
              dispatch,
              (waiting, next) => ({
                ...next,
                deltaX: num(waiting.deltaX) + num(next.deltaX),
                deltaY: num(waiting.deltaY) + num(next.deltaY),
              }),
            );
          } else {
            const copyRead = await tab.control.human(viewer.id, async () =>
              refusesPress(message, aimedAt)
                ? undefined
                : dispatchViewerInput(tab, session, viewer, message),
            );
            await copyRead?.();
          }
        }
      } catch {
        // A failed release (for example a key-up) is itself retryable. Failed input is not.
        if (ending && privacy.owns(key, viewerSessionId)) {
          broadcastControl(tab, { sessionId: viewerSessionId, outcome: "failed" });
          return;
        }
        if (admitted) privacy.inputDropped(key);
        viewer.sequence.dropped++;
        if (tab.control.controller === viewer.id) tab.droppedInputs++;
        broadcastControl(tab);
      }
    };
    return {
      output,
      mayView,
      setPaused,
      setFrameCap,
      enqueueInput,
      input: (raw: unknown) => Effect.promise(() => enqueueInput(raw)),
    } satisfies ServerBrowserViewer;
  });

  // Subscribe before forking: a forked stream subscribes only once it runs, so a tab opened
  // right after startup would publish its `opened` event to no one and never load.
  const managerEvents = yield* manager.subscribeEvents;
  yield* Stream.fromSubscription(managerEvents).pipe(
    Stream.runForEach(mirrorManagerEvent),
    Effect.forkScoped,
  );
  if (
    !PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment) &&
    (yield* PreviewBrowserHost.sandboxBlocked)
  ) {
    yield* Effect.logWarning(
      `This host blocks the sandbox T3's browser runs in, so browser tabs and HTML previews will not start. Run \`${setupCommand}\` once to allow it.`,
    );
  }

  yield* desktopChannel.detached.pipe(
    Stream.runForEach((key) =>
      Effect.sync(() => {
        const tab = tabs.get(tabKey(key.threadId, key.tabId));
        if (tab?.desktop) dropTab(tab, false);
      }),
    ),
    Effect.forkScoped,
  );
  // The desktop keeps the tabs an agent uses focused until its turn ends, not just per command.
  yield* Stream.fromSubscription(agentTurns).pipe(
    Stream.runForEach((change) => desktopChannel.turn(change.threadId, change.active)),
    Effect.forkScoped,
  );
  // Reconnect returned pages immediately so all clients keep receiving URL and title changes.
  yield* desktopChannel.attached.pipe(
    Stream.runForEach((key) =>
      Effect.gen(function* () {
        if (tabs.has(tabKey(key.threadId, key.tabId))) return;
        const { sessions } = yield* manager.list({ threadId: ThreadId.make(key.threadId) });
        const snapshot = sessions.find(
          (session) => session.tabId === key.tabId && session.runtime === "server",
        );
        if (snapshot) yield* Effect.promise(() => ensureTab(snapshot).catch(Function.constVoid));
      }).pipe(Effect.ignore),
    ),
    Effect.forkScoped,
  );
  yield* Effect.sync(() => {
    closeIdleAgentTabs();
    stopUnwatchedTabs();
  }).pipe(Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)), Effect.forkScoped);
  const environmentId = yield* environment.getEnvironmentId;
  yield* manager.registerRuntime({
    privateOwner: privacy.owner,
    privateEpoch: privacy.epoch,
    inheritPrivacy: (snapshot) => {
      if (snapshot.openerTabId)
        privacy.openedFrom(
          tabKey(snapshot.threadId, snapshot.tabId),
          tabKey(snapshot.threadId, snapshot.openerTabId),
          snapshot,
        );
    },
    mayOperate: (threadId, tabId, sessionId) =>
      tabId
        ? privacy.mayView(tabKey(threadId, tabId), sessionId)
        : [...tabs.values()].every(
            (tab) =>
              tab.threadId !== threadId || privacy.mayView(tabKey(threadId, tab.tabId), sessionId),
          ),
    reload,
    open: Effect.fn("ServerBrowser.openForThread")(function* ({ threadId, url, profileId }) {
      const resolved = yield* Effect.try({
        try: () => resolveOpenProfile(profileId) ?? DEFAULT_BROWSER_PROFILE_ID,
        catch: launchFailure,
      });
      const tab = yield* openTab({
        threadId,
        url,
        runtime: "server",
        reveal: true,
        profileId: resolved,
      });
      return {
        target: "app" as const,
        environmentId,
        threadId,
        tabId: tab.tabId,
        runtime: tab.desktop ? ("desktop" as const) : ("server" as const),
        engineLabel: tab.engine.label,
        profileId: resolved,
        profileName: tab.profileName,
      };
    }),
    status: (threadId) => ({
      environmentId,
      ...(threadId ? { threadId } : {}),
      defaultProfileId: DEFAULT_BROWSER_PROFILE_ID,
      ...profileStatus(),
      tabs: [...tabs.values()]
        .filter((tab) => tab.control.isOpen && tab.threadId === threadId)
        .map((tab) => {
          const privateSignIn = privacy.isPrivate(tabKey(tab.threadId, tab.tabId));
          return {
            tabId: tab.tabId,
            runtime: tab.desktop ? ("desktop" as const) : ("server" as const),
            owner: tabOwner(tab),
            engine: tab.engine,
            storeClass: tab.storeClass,
            profileName: tab.profileName,
            profileId: tab.profileId,
            openerTabId: tab.openerTabId,
            privateSignIn,
            loading: !privateSignIn && tab.loading,
            ...tab.control.handoffStatus,
          };
        }),
    }),
  });
  const hostSession = broker
    .connect(
      {
        clientId: SERVER_HOST_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "connected") {
              hostConnectionId = event.connectionId;
              return Effect.sync(reportLiveTabs);
            }
            return handleRequest(event.connectionId, event.request).pipe(
              Effect.forkScoped,
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  // The broker disconnects timed-out hosts, including slow first installs. Reconnect.
  yield* hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(HOST_RECONNECT_DELAY)),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      privacy.stop();
      await contexts.close();
    }),
  );

  const hasPrivateTab = (profileId: string) =>
    [...tabs].some(([key, tab]) => tab.profileId === profileId && privacy.isPrivate(key));
  const clearProfile = (profileId: string) =>
    Effect.tryPromise({
      try: async () => {
        if (hasPrivateTab(profileId))
          throw new Error("End private sign-in before clearing this profile.");
        await contexts.clearProfile(profileId);
      },
      catch: (cause) => new PreviewClearProfileError({ profileId, cause }),
    });

  const setPrivateSignIn: ServerBrowser["Service"]["setPrivateSignIn"] = Effect.fn(
    "ServerBrowser.setPrivateSignIn",
  )(function* (
    { threadId, tabId, private: isPrivate, afterSeq, releaseWarningId },
    viewerSessionId = "",
  ) {
    const { sessions } = yield* manager.list({ threadId });
    if (!sessions.some((session) => session.tabId === tabId && session.runtime === "server"))
      return yield* new PreviewSessionLookupError({ threadId, tabId });
    const key = tabKey(threadId, tabId);
    return yield* Effect.tryPromise({
      try: async () => {
        if (isPrivate) return privacy.start(key, viewerSessionId);
        if (privacy.isPrivate(key) && !privacy.owns(key, viewerSessionId))
          throw new BrowserControlInterrupted();
        if (afterSeq !== undefined && privacy.isPrivate(key)) {
          const tab = tabs.get(key);
          const viewer =
            tab && [...tab.viewers].find((entry) => entry.id === tab.control.controller);
          if (!tab || !viewer) throw new BrowserControlInterrupted();
          const generation = tab.control.generation;
          const stillPrivate = privacy.currentSignIn(key);
          await viewer.sequence.through(afterSeq);
          if (!stillPrivate() || generation !== tab.control.generation)
            throw new BrowserControlInterrupted();
        }
        const notice = await endPrivateSignIn(key, viewerSessionId, releaseWarningId);
        if (notice && releaseWarningId === undefined) throw new BrowserControlInterrupted();
        return notice;
      },
      catch: () => new PreviewControlRequiredError({ tabId }),
    });
  });

  return ServerBrowser.of({
    attachViewer,
    setPrivateSignIn,
    clearProfile,
    profileReporter,
    openDownload,
    answerFileChooser,
  });
});

export const layer = Layer.effect(ServerBrowser, make);
