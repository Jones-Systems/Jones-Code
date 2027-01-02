/* oxlint-disable t3code/no-untranslated-copy -- test-only button text */
import { RouterContextProvider, type AnyRouter } from "@tanstack/react-router";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperQuestionTarget,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import type { ThreadReferenceExcerpt } from "@t3tools/contracts/jones/threadReferenceExcerpt";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { workstreamContextRecord } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { useState, type ReactNode } from "react";
import { expect, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useComposerDraftStore } from "~/composerDraftStore";
import { AttentionNotificationDock } from "~/jones/attentionNotifications/AttentionNotificationDock";
import { AttentionPanelWindow } from "~/jones/attentionNotifications/AttentionPanelWindow";
import { releaseAttachmentUpload, useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { imageContextReference } from "~/lib/composerContextRecords";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import * as fake from "../../../test/fakeEnvironment";
import { act, render, stubGlobal, type RenderOptions } from "../../../test/render";
import {
  makeQuestion,
  openThreads,
  path,
  threadWithQuestions,
} from "../questionAnswer/questionAppFixtures";
import { SuperwhisperCoordinator } from "./SuperwhisperCoordinator";
import { useSuperwhisperStore } from "./superwhisperStore";
import {
  armFixture,
  bridgeFixture,
  fileFixture,
  screenshotFixture,
} from "./superwhisperTestFixtures";

type FakeThread = fake.FakeThread;
export type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;
export type App = Awaited<ReturnType<typeof openRecording>>;
/** What a click or key does to the open app before the Enter under test. */
export type Go = (app: App) => Promise<unknown>;

export const recording = () => vi.fn<Detect>(async () => ({ available: true }));
/** One that has stopped, with only its transcript unfinished. */
export const stopped = (taken = false) =>
  vi.fn<Detect>(async () => ({ available: true, stopped: true, taken }));
export const noRecording = () => vi.fn<Detect>(async () => ({ available: false }));

let threadCount = 0;
export function newThread(...questions: UserInputQuestion[]): FakeThread {
  const name = `enter-${++threadCount}`;
  return questions.length > 0
    ? threadWithQuestions(name, questions)
    : fake.threadWithHistory(name, 1);
}
/** A thread whose composer offers Resume thread, which plain Enter also does. */
export function interruptedThread(): FakeThread {
  const thread = newThread();
  return { ...thread, runs: thread.runs.map((run) => ({ ...run, status: "interrupted" })) };
}
export const single = (index: number) => makeQuestion(index);
export const multi = (index: number) => makeQuestion(index, { multiSelect: true });

export const questionTarget = (
  thread: FakeThread,
  questionId: string,
): SuperwhisperQuestionTarget => ({
  kind: "question",
  environmentId: fake.ENVIRONMENT_ID,
  threadId: thread.id,
  requestId: thread.runtimeRequests![0]!.id,
  questionId,
});

export const text = (shown: string | RegExp) => page.getByText(shown);
export const button = (name: string | RegExp) => page.getByRole("button", { name });
export const option = (name: string) => button(new RegExp(`Option ${name}`));
export const answerField = () => page.getByLabelText("Your answer");
export const composer = () => page.getByTestId("composer-editor");
export const messages = ({ id }: FakeThread) => text(new RegExp(`^Answer 0 for ${id}\\.`));
export const waiting = () => button("Waiting for Superwhisper recording. Click to cancel.");
export const cardToggle = () =>
  document.querySelector<HTMLButtonElement>("[data-pending-user-input-toggle]")!;
export const visible = (locator: Locator) =>
  expect.element(locator, { timeout: 3_000, interval: 10 }).toBeVisible();

export const click = (target: Locator | Element) => userEvent.click(target);
export const keys = (typed: string) => userEvent.keyboard(typed);
export const pressEnter = () => keys("{Enter}");
/** One press held down: the browser repeats the key until it is released. */
export const holdEnter = () => keys("{Enter>4/}");
export const inComposer = () => click(composer());
export const inAnswer = () => click(answerField());
export const onMessages: Go = ({ thread }) => click(messages(thread));

export function dockAnswer(doc = document) {
  return vi.waitFor(
    () => {
      const field = doc.querySelector<HTMLTextAreaElement>('[data-slot="attention-dock"] textarea');
      expect(field).not.toBeNull();
      return field!;
    },
    { interval: 5 },
  );
}

/** Mounts the real dock since the fake connection does not advertise pending requests in its shells. */
export async function showQuestionDock(app: App, thread: FakeThread, poppedOut = false) {
  const entry = {
    kind: "input",
    key: thread.id,
    environmentId: fake.ENVIRONMENT_ID,
    threadId: thread.id,
    requestId: thread.runtimeRequests![0]!.id,
    title: thread.title,
    projectId: null,
    waitingSince: null,
  } as const;
  await app.show(
    <AppAtomRegistryProvider>
      <AttentionPanelWindow active={poppedOut}>
        {(layout) => (
          <AttentionNotificationDock
            entries={[entry]}
            layout={poppedOut ? layout : "floating"}
            surface={poppedOut ? "popout" : "dock"}
            onOpenThread={() => {}}
            onHide={() => {}}
          />
        )}
      </AttentionPanelWindow>
    </AppAtomRegistryProvider>,
    { router: false },
  );
}
/** In the empty message box of an interrupted thread, where Enter resumes it. */
export async function atResume() {
  await visible(button("Resume thread"));
  await inComposer();
}
/** Clicks buttons in turn, by a pattern for each name, which leaves focus on `focused`. */
export async function pick(names: ReadonlyArray<string>, focused = names[0]!) {
  for (const name of names) await click(button(new RegExp(name)));
  await expect.element(button(new RegExp(focused)), { timeout: 3_000, interval: 10 }).toHaveFocus();
}
/** Lets React and an answered check finish, so a wrong capture or send would have happened. */
export const settle = () => act(async () => {});

/** Drags the open thread's title through the same pointer sensor a user uses. */
export async function dragThreadIntoComposer(app: App, waitForExcerpt?: Promise<void>) {
  await act(() =>
    fake.updateFakeServerConfig((config) => ({
      ...config,
      environment: {
        ...config.environment,
        capabilities: { ...config.environment.capabilities, inlineMessageContext: true },
      },
    })),
  );
  const excerpt: ThreadReferenceExcerpt = {
    status: "unavailable",
    capturedAt: "2026-12-06T15:00:00.000Z",
    reason: "unsupported_source_server",
  };
  const reply = fake.answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadReferenceExcerpt, () =>
    Effect.gen(function* () {
      if (waitForExcerpt) yield* Effect.promise(() => waitForExcerpt);
      return { threadId: app.thread.id, excerpt };
    }),
  );
  app.defer(async () => reply[Symbol.dispose]());
  const title = button(`Focus thread in sidebar: ${app.thread.title}`).element();
  const editor = composer().element();
  await act(() => {
    const send = (target: EventTarget, type: string, place: Element) => {
      const { x, y, width, height } = place.getBoundingClientRect();
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x + width / 2,
          clientY: y + height / 2,
        }),
      );
    };
    send(title, "pointerdown", title);
    send(document, "pointermove", editor);
    send(document, "pointerup", editor);
  });
  await visible(composer().getByText(app.thread.title));
  if (!waitForExcerpt) {
    const ref = scopeThreadRef(fake.ENVIRONMENT_ID, app.thread.id);
    await vi.waitFor(
      () => {
        expect(
          useComposerDraftStore.getState().getComposerDraft(ref)?.threadContexts[0]?.excerpt,
        ).toEqual(excerpt);
      },
      { interval: 5 },
    );
  }
}

export async function addWorkstream(app: App) {
  const ref = scopeThreadRef(fake.ENVIRONMENT_ID, app.thread.id);
  const store = useComposerDraftStore.getState();
  const record = workstreamContextRecord("enter-workstream", "Release workstream");
  app.defer(() => act(() => store.clearComposerContent(ref)));
  await act(() => store.addWorkstreamContexts(ref, [record]));
  await visible(composer().getByText(record.label));
}

const pullRequestUrl = "https://github.com/Jones-Systems/Jones-Code/pull/2258";

export async function pastePullRequest(_app: App) {
  await inComposer();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", pullRequestUrl);
  await act(() => {
    composer()
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
  });
  await vi.waitFor(() => expect(composer().element().textContent).toContain(pullRequestUrl), {
    interval: 5,
  });
}

export async function addFile(app: App) {
  const ref = scopeThreadRef(fake.ENVIRONMENT_ID, app.thread.id);
  const file = fileFixture(`${app.thread.id}-file`);
  const store = useComposerDraftStore.getState();
  const attachmentId = `${file.id}-uploaded`;
  app.defer(async () => {
    await act(() => store.clearComposerContent(ref));
    releaseAttachmentUpload(file.id);
  });
  await act(() => {
    useAttachmentUploadStore.setState(({ uploadsByImageId }) => ({
      uploadsByImageId: {
        ...uploadsByImageId,
        [file.id]: { status: "ready", environmentId: ref.environmentId, attachmentId },
      },
    }));
    store.addFiles(ref, [file]);
  });
  await visible(button(`Remove ${file.name}`));
}

/** A screenshot that has joined the draft and finished uploading. */
export async function addScreenshot(app: App, { inline = false } = {}) {
  const ref = scopeThreadRef(fake.ENVIRONMENT_ID, app.thread.id);
  const image = screenshotFixture(`${app.thread.id}-screenshot`);
  const attachmentId = `${image.id}-uploaded`;
  const assetUrls = fake.answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
  );
  const store = useComposerDraftStore.getState();
  app.defer(async () => {
    assetUrls[Symbol.dispose]();
    await act(() => {
      store.clearComposerContent(ref);
      releaseAttachmentUpload(image.id);
    });
  });
  await act(() => {
    useAttachmentUploadStore.setState(({ uploadsByImageId }) => ({
      uploadsByImageId: {
        ...uploadsByImageId,
        [image.id]: { status: "ready", environmentId: ref.environmentId, attachmentId },
      },
    }));
    store.addImage(ref, image);
    if (inline) store.setPrompt(ref, formatInlineContextReference(imageContextReference(image)));
  });
  await visible(button("Remove screenshot.png"));
  return attachmentId;
}

/** Everything that reached the server and that an owner could mind. */
export const sent = () =>
  fake
    .dispatchedCommands()
    .map(({ type }) => type)
    .filter((type) => /^(message\.|run\.|queue\.|runtime-request\.)/.test(type));
const texts = (locator: Locator) => locator.elements().map(({ textContent }) => textContent);
const noticeTitlePattern =
  /^(Superwhisper recording not attached|Couldn't check for a Superwhisper recording)$/;
/** What Enter could change besides starting a capture. */
export const state = () => ({
  sent: sent(),
  picked: [...document.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')]
    .filter(
      (el) =>
        /^Option/.test(el.textContent?.trim() ?? "") &&
        el.checkVisibility({ visibilityProperty: true }),
    )
    .map((el) => el.textContent),
  shown: texts(text(/^(\d\/\d|Clicked \d+)$/)),
  toggle: cardToggle()?.dataset.pendingUserInputToggle,
  notices: [
    ...document.querySelectorAll(
      '[data-slot="toast-title"], [data-slot="superwhisper-enter-cue"] p',
    ),
  ].filter(
    (el) =>
      noticeTitlePattern.test(el.textContent?.trim() ?? "") &&
      el.checkVisibility({ visibilityProperty: true }),
  ).length,
});

/** Enter, pressed twice, records for `arms` alone or shows one `notice`, and does nothing else. */
export async function expectEnter(
  app: App,
  arms: ReadonlyArray<string | SuperwhisperTarget>,
  {
    notice,
    press = pressEnter,
    between,
  }: { notice?: string | RegExp; press?: () => Promise<void>; between?: () => Promise<void> } = {},
) {
  const before = state();
  // Checked after each press, since two presses put a toggle back.
  for (const index of [1, 2]) {
    if (index === 2) await between?.();
    await press();
    await app.armed(...arms);
    if (notice) await visible(text(notice));
    await settle();
    await app.armed(...arms);
    expect(app.bridge.cancel).not.toHaveBeenCalled();
    expect(state()).toEqual({ ...before, notices: notice ? 1 : 0 });
  }
}

function ClickCounter() {
  const [clicks, setClicks] = useState(0);
  return (
    <button className="fixed top-0 left-0 z-50" onClick={() => setClicks(clicks + 1)}>
      {`Clicked ${clicks}`}
    </button>
  );
}

const desktopShell = (superwhisper: DesktopSuperwhisperBridge) =>
  stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    superwhisper,
  });

function mountRecorder(router: AnyRouter) {
  return render(
    <AppAtomRegistryProvider>
      <RouterContextProvider router={router}>
        <SuperwhisperCoordinator />
      </RouterContextProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
}

/** One run of the whole app, whose desktop connects once the app is up. */
export async function startApp(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  desktop = bridgeFixture({ questionTargets: true }),
) {
  await using stack = new AsyncDisposableStack();
  const { router } = stack.use(
    await openThreads(threads, undefined, undefined, { sidebar: false }),
  );
  stack.use(desktopShell(desktop.bridge));
  await visible(messages(threads[0]));
  stack.use(await mountRecorder(router));
  const resources = stack.move();
  return { ...desktop, router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

/** The whole app on a desktop with the recorder. */
export async function openRecording(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  detect: Detect | null = recording(),
  { coordinator = false, initialPath = path(threads[0].id) } = {},
) {
  await using stack = new AsyncDisposableStack();
  const [thread] = threads;
  const { bridge, emit } = bridgeFixture({ questionTargets: true });
  let arms = 0;
  bridge.arm.mockImplementation(async ({ target }) => {
    const arm = armFixture(target, `${thread.id}-${++arms}`);
    emit({ type: "arm-updated", arm });
    return arm;
  });
  const { router } = stack.use(
    await openThreads(threads, undefined, initialPath, {
      sidebar: false,
      onOpen: () => {
        useSuperwhisperStore.getState().resetForTests();
        if (!coordinator) {
          useSuperwhisperStore.setState({ supported: true, questionTargets: true });
        }
      },
      onDispose: () => {
        useSuperwhisperStore.getState().resetForTests();
      },
    }),
  );
  // Added once the app is up, since a desktop shell provides far more than the recorder.
  stack.use(desktopShell({ ...bridge, ...(detect ? { detectRecording: detect } : {}) }));
  if (coordinator) stack.use(await mountRecorder(router));
  if (initialPath === path(thread.id)) await visible(messages(thread));
  const target = (id: string) => ({
    kind: id.startsWith("q-") ? "question" : "thread",
    environmentId: fake.ENVIRONMENT_ID,
    threadId: id.startsWith("enter-") ? id : thread.id,
    ...(id.startsWith("q-") && { requestId: thread.runtimeRequests![0]!.id, questionId: id }),
  });
  const resources = stack.move();
  const show = async (ui: ReactNode, options?: RenderOptions) =>
    void resources.use(
      await render(
        options?.router === false ? (
          <RouterContextProvider router={router}>{ui}</RouterContextProvider>
        ) : (
          ui
        ),
        options,
      ),
    );
  return {
    bridge,
    emit,
    thread,
    defer: (restore: () => Promise<void>) => resources.defer(restore),
    show,
    showPopover: () =>
      show(
        <Popover>
          <PopoverTrigger openOnHover delay={0} className="fixed top-0 left-0 z-50">
            Open me
          </PopoverTrigger>
          <PopoverPopup initialFocus={false}>Popover details</PopoverPopup>
        </Popover>,
        { router: false, locale: false },
      ),
    /** Clicks a button beside the app, which keeps focus and counts its clicks. */
    clickBeside: async () => {
      await show(<ClickCounter />, { router: false, locale: false });
      await click(button("Clicked 0"));
      await visible(button("Clicked 1"));
    },
    open: async (next: FakeThread) => {
      await act(() => router.navigate({ to: path(next.id) }));
      await visible(messages(next));
    },
    /** All captures, including the full target when a question belongs to another thread. */
    armed: (...ids: ReadonlyArray<string | SuperwhisperTarget>) =>
      vi.waitFor(
        () =>
          expect(bridge.arm.mock.calls.map(([call]) => call.target)).toEqual(
            ids.map((id) => (typeof id === "string" ? target(id) : id)),
          ),
        { interval: 5 },
      ),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}
